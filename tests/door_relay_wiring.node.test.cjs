'use strict';

// Wiring of the merchant door relay switch (MERCHANT_DOOR_RELAY, MERCHANT_DOOR_RELAY_URL). What is pinned:
//   - off (the default): ucpBuyerAgentClient's default merchant transport is createPublicNetworkFetch, exactly as
//     before, and the catalog attribution default fetch is globalThis.fetch;
//   - on with a valid URL: both default to the relay fetch (an injected fetch still wins), and the relay hop carries
//     our ID token while the merchant's own headers (a Shopify bearer included) ride inside the body;
//   - on with no valid URL: door calls refuse with PIVOTA_RELAY_UNCONFIGURED, one warning, and nothing goes out on
//     either path (fail closed, never back onto the gateway's own egress);
//   - payment partners never use the relay: only an allowlist of files may name it.
// Every outbound call here lands on a fake (node:https.request swapped, globalThis.fetch swapped).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nodeHttps = require('node:https');
const { EventEmitter } = require('node:events');

const { createUcpBuyerAgentClient } = require('../src/services/ucpBuyerAgentClient');
const {
  resetMerchantDoorRelayState,
  merchantDoorFetchFromEnv,
  METADATA_IDENTITY_URL,
} = require('../src/services/doorRelay/relayFetch');

const RELAY = 'https://door-relay.example';
const ENV_KEYS = [
  'MERCHANT_DOOR_RELAY', 'MERCHANT_DOOR_RELAY_URL',
  'SHOPIFY_CATALOG_CLIENT_ID', 'SHOPIFY_CATALOG_CLIENT_SECRET', 'SHOPIFY_CATALOG_ID', 'SHOPIFY_CATALOG_DRAFT_PROFILE_URL',
];
const PUBLIC_LOOKUP = (_h, _o, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }]);

function jwt(claims) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.c2ln`;
}
const ID_TOKEN = jwt({ aud: RELAY, exp: Math.floor(Date.now() / 1000) + 3600, kind: 'google-id-token-fixture' });

let saved;
let realFetch;
let realRequest;
let httpsCalls;
let fetchCalls;

function stubHttps() {
  nodeHttps.request = (url, opts) => {
    httpsCalls.push({ hostname: url.hostname, headers: opts.headers });
    const request = new EventEmitter();
    request.write = () => true;
    request.destroy = () => {};
    request.end = () => process.nextTick(() => request.emit('error', Object.assign(new Error('stopped here'), { code: 'ECONNRESET' })));
    return request;
  };
}

/** globalThis.fetch as the metadata server plus the relay; `answer(payload)` plays the merchant. */
function stubFetch(answer) {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (u.startsWith(METADATA_IDENTITY_URL)) return new Response(ID_TOKEN, { status: 200 });
    if (u === `${RELAY}/v1/fetch`) {
      const payload = JSON.parse(init.body);
      const merchant = answer(payload);
      return new Response(JSON.stringify({
        status: merchant.status || 200,
        headers: [['content-type', 'application/json']],
        body_b64: Buffer.from(JSON.stringify(merchant.json)).toString('base64'),
      }), { status: 200 });
    }
    throw new Error(`unexpected direct fetch to ${u}`);
  };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  realFetch = globalThis.fetch;
  realRequest = nodeHttps.request;
  httpsCalls = [];
  fetchCalls = [];
  stubHttps();
  globalThis.fetch = async (url, init) => { fetchCalls.push({ url: String(url), init }); throw new Error('no network in tests'); };
  resetMerchantDoorRelayState();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  nodeHttps.request = realRequest;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  resetMerchantDoorRelayState();
});

const relayHops = () => fetchCalls.filter((c) => c.url === `${RELAY}/v1/fetch`);

describe('ucpBuyerAgentClient default merchant transport', () => {
  test('off (unset): the pinned node:https transport, as before; no relay, no metadata call', async () => {
    const client = createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, dnsLookup: PUBLIC_LOOKUP });
    await assert.rejects(client.discoverEndpoint('https://merchant.example'), { code: 'ECONNRESET' });
    assert.equal(httpsCalls.length, 1);
    assert.equal(httpsCalls[0].hostname, 'merchant.example');
    assert.equal(fetchCalls.length, 0);
  });

  test('off (any value but "on"): same', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'true';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    const client = createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, dnsLookup: PUBLIC_LOOKUP });
    await assert.rejects(client.discoverEndpoint('https://merchant.example'));
    assert.equal(httpsCalls.length, 1);
    assert.equal(fetchCalls.length, 0);
  });

  test('on + URL: the relay carries the call; the ID token is only on the hop', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: { ucp: { version: '2026-04-08', services: {} } } }));
    const client = createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0 });
    const out = await client.discoverEndpoint('https://merchant.example');
    assert.equal(out.status, 200);
    assert.equal(out.wellKnownUrl, 'https://merchant.example/.well-known/ucp');
    assert.equal(httpsCalls.length, 0, 'the gateway itself opened no merchant socket');
    const hops = relayHops();
    assert.equal(hops.length, 1);
    assert.equal(hops[0].init.headers.authorization, `Bearer ${ID_TOKEN}`);
    const payload = JSON.parse(hops[0].init.body);
    assert.equal(payload.url, 'https://merchant.example/.well-known/ucp');
    assert.equal(payload.method, 'GET');
    assert.equal(JSON.stringify(payload).includes(ID_TOKEN), false);
    assert.equal(fetchCalls.filter((c) => c.url.startsWith(METADATA_IDENTITY_URL)).length, 1);
  });

  test('on + URL: an explicit fetchImpl / merchantFetchImpl still wins', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    const seen = [];
    const fake = async (url) => { seen.push(String(url)); return new Response('{}', { status: 404 }); };
    await createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, fetchImpl: fake }).discoverEndpoint('https://merchant.example');
    await createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, merchantFetchImpl: fake }).discoverEndpoint('https://merchant.example');
    assert.equal(seen.length, 2);
    assert.equal(fetchCalls.length, 0);
    assert.equal(httpsCalls.length, 0);
  });

  for (const [label, url] of [['missing', undefined], ['http', 'http://door-relay.example'], ['garbage', 'not a url']]) {
    test(`on + ${label} URL: door calls refuse with PIVOTA_RELAY_UNCONFIGURED and nothing goes out`, async () => {
      process.env.MERCHANT_DOOR_RELAY = 'on';
      if (url !== undefined) process.env.MERCHANT_DOOR_RELAY_URL = url;
      const warnings = [];
      const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), info() {}, error() {} };
      for (let i = 0; i < 2; i += 1) {
        const client = createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, dnsLookup: PUBLIC_LOOKUP, logger });
        await assert.rejects(client.discoverEndpoint('https://merchant.example'), { code: 'PIVOTA_RELAY_UNCONFIGURED' });
      }
      assert.equal(httpsCalls.length, 0, 'no fallback onto the gateway egress');
      assert.equal(fetchCalls.length, 0);
      assert.equal(warnings.length, 1, 'warned once');
      assert.equal(JSON.stringify(warnings).includes('door-relay.example'), false, 'the URL value is not logged');
    });
  }
});

describe('Shopify catalog attribution default fetch', () => {
  let attribution;
  beforeEach(async () => { attribution = await import('../mcp-server/src/shopifyCatalogAttribution.js'); });

  test('off: globalThis.fetch, called directly', async () => {
    const seen = [];
    globalThis.fetch = async (url) => { seen.push(String(url)); return new Response('{}'); };
    await attribution.attributionFetch({})(attribution.TOKEN_ENDPOINT, { method: 'POST' });
    assert.deepEqual(seen, [attribution.TOKEN_ENDPOINT]);
  });

  test('on + no URL: refuses (the lookup then fails and the cart is built as today)', async () => {
    const quiet = { MERCHANT_DOOR_RELAY: 'on' };
    const fetchFn = attribution.attributionFetch(quiet);
    await assert.rejects(fetchFn(attribution.CATALOG_ENDPOINT, {}), { code: 'PIVOTA_RELAY_UNCONFIGURED' });
    assert.equal(fetchCalls.length, 0);
  });

  test('on + URL: the default client sends the token exchange and the catalog lookup through the relay', async () => {
    Object.assign(process.env, {
      MERCHANT_DOOR_RELAY: 'on',
      MERCHANT_DOOR_RELAY_URL: RELAY,
      SHOPIFY_CATALOG_CLIENT_ID: 'client-id-fixture',
      SHOPIFY_CATALOG_CLIENT_SECRET: 'client-secret-fixture',
      SHOPIFY_CATALOG_ID: '01testcatalogid000000000000',
      SHOPIFY_CATALOG_DRAFT_PROFILE_URL: 'https://agent.example/.well-known/ucp-agent-catalog-draft',
    });
    const shopifyToken = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, kind: 'shopify-token-fixture' });
    stubFetch((payload) => {
      if (payload.url === attribution.TOKEN_ENDPOINT) return { json: { access_token: shopifyToken } };
      return { json: { jsonrpc: '2.0', id: 1, result: { structuredContent: { products: [] } } } };
    });
    attribution.resetDefaultCatalogAttribution();
    try {
      await attribution.defaultCatalogAttribution().lookupTracked(['gid://shopify/ProductVariant/123'], {
        market: 'US', sellerHost: 'store.example', budgetMs: 800,
      });
    } finally {
      attribution.resetDefaultCatalogAttribution();
    }
    const hops = relayHops();
    const urls = hops.map((h) => JSON.parse(h.init.body).url);
    assert.deepEqual(urls, [attribution.TOKEN_ENDPOINT, attribution.CATALOG_ENDPOINT]);
    for (const hop of hops) assert.equal(hop.init.headers.authorization, `Bearer ${ID_TOKEN}`);
    const catalogHeaders = JSON.parse(hops[1].init.body).headers;
    assert.deepEqual(catalogHeaders.find(([n]) => n.toLowerCase() === 'authorization'), ['authorization', `Bearer ${shopifyToken}`],
      'the merchant-side bearer rides inside the body; the outer header is ours');
    assert.equal(fetchCalls.some((c) => c.url === attribution.TOKEN_ENDPOINT || c.url === attribution.CATALOG_ENDPOINT), false,
      'no direct call to the catalog or its token endpoint');
  });

  test('on + URL: the Global Catalog shadow search (searchCatalog) goes through the relay with the lane budget', async () => {
    Object.assign(process.env, {
      MERCHANT_DOOR_RELAY: 'on',
      MERCHANT_DOOR_RELAY_URL: RELAY,
      SHOPIFY_CATALOG_CLIENT_ID: 'client-id-fixture',
      SHOPIFY_CATALOG_CLIENT_SECRET: 'client-secret-fixture',
      SHOPIFY_CATALOG_DRAFT_PROFILE_URL: 'https://agent.example/.well-known/ucp-agent-catalog-draft',
    });
    const shopifyToken = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, kind: 'shopify-token-fixture' });
    stubFetch((payload) => {
      if (payload.url === attribution.TOKEN_ENDPOINT) return { json: { access_token: shopifyToken } };
      return { json: { jsonrpc: '2.0', id: 1, result: { structuredContent: { products: [] } } } };
    });
    attribution.resetDefaultCatalogAttribution();
    let out;
    try {
      out = await attribution.defaultCatalogAttribution().searchCatalog({ query: 'example', country: 'US', limit: 10 }, { budgetMs: 1500 });
    } finally {
      attribution.resetDefaultCatalogAttribution();
    }
    assert.equal(out.status, 200);
    const hops = relayHops().map((h) => JSON.parse(h.init.body));
    assert.deepEqual(hops.map((p) => p.url), [attribution.TOKEN_ENDPOINT, attribution.CATALOG_ENDPOINT]);
    assert.ok(hops[1].timeout_ms > 0 && hops[1].timeout_ms <= 1500, 'the relay caps the catalog call at what is left of the lane budget');
    assert.equal(httpsCalls.length, 0);
    assert.equal(fetchCalls.some((c) => c.url === attribution.CATALOG_ENDPOINT), false, 'no direct call to the catalog');
  });

  test('attributionFetch and the buyer client share one relay fetch per origin (one token cache)', async () => {
    const env = { MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY };
    assert.equal(attribution.attributionFetch(env), merchantDoorFetchFromEnv({ env }));
  });
});

describe('payment partners never use the relay', () => {
  const ROOT = path.join(__dirname, '..');
  const ALLOWED = new Set([
    'src/services/doorRelay/relayFetch.js',
    'src/services/doorRelay/server.js',
    'src/services/ucpBuyerAgentClient.js',
    'mcp-server/src/shopifyCatalogAttribution.js',
    // Merchant-facing reads moved onto createMerchantDoorFetch (G1). Each is pinned by count in the inventory below.
    'src/server.js', // shop.json currency read only
    'src/services/magentoShopper.js', // Same-origin storefront URL and guest quote reads. No payment partner calls.
    'src/services/magentoGuestCart.js', // Guest cart preparation on the authorized merchant's own REST and GraphQL endpoints.
    'src/services/cafe24GlobalCatalog.js',
    'src/services/liveMerchantSearchPrice.js',
    'src/services/shoplineLiveLookup.js', // Signed, read-only catalog Lookup for an authorized Agent.
    'src/services/shopifyVariantResolver.js',
    // Anonymous product discovery only, with the same relay switch and no direct fallback.
    'mcp-server/src/federatedStorefront.js',
    'mcp-server/test/federatedStorefront.test.js',
    'src/services/storefrontProductPage.js',
    // The product-selection store reader: the selected product's own .js/.json read, through createMerchantDoorFetch.
    'src/selection/productOptions.js',
    // ADR-033 Amendment 1's live checks read a seller's own door ONLY through the relay (relay off: nothing is read).
    'src/services/liveLane/sellerDoorFacts.js',
    // The five-stage live-lane shadow reads stores' doors through that reader, so through the relay only, and starts
    // nothing while the relay is off (LIVE_LANE_SHADOW_STAGES=full). It makes no relay call of its own.
    'src/services/liveLane/getOffersLiveShadow.js',
    'tests/seller_live_checks.node.test.cjs',
    'tests/seller_door_listing.node.test.cjs',
    'tests/get_offers_live_shadow.node.test.cjs',
    // Reads FLAG_MANIFEST's LIVE_LANE_SHADOW_STAGES row, which names MERCHANT_DOOR_RELAY=on. It makes no relay call.
    'tests/get_offers_live_lane_wiring.node.test.cjs',
    'tests/door_relay_server.node.test.cjs',
    'tests/door_relay_fetch.node.test.cjs',
    'tests/door_relay_wiring.node.test.cjs',
    'tests/door_relay_signed_roundtrip.node.test.cjs',
    // Pins that the catalog client's requests leave the relay with its User-Agent (the relay's transport adds none).
    // Real relay client and handler on 127.0.0.1 with a fake outbound transport; it makes no network call.
    'mcp-server/test/shopifyCatalogUserAgent.test.js',
    // The manual, read-only Cafe24 store UCP probe (a staging job, not CI) reads one store's door through
    // createMerchantDoorFetch, so MERCHANT_DOOR_RELAY=on sends it via the relay. It reads the relay env only to
    // refuse an on-without-URL start and to label its transport.
    'scripts/probe-cafe24-store-ucp.cjs',
    'tests/probe_cafe24_store_ucp.node.test.cjs',
  ]);
  const PAYMENT_RE = /reap|evonet|visa|agenpa[sz]|a2a|card|payment|psp|stripe|adyen|checkout_pay/i;
  // Skipped anywhere: dependencies and git. Skipped at the top only: folders that hold no gateway code.
  const SKIP_ANYWHERE = new Set(['node_modules', '.git']);
  const SKIP_TOP = new Set(['artifacts', 'tmp', 'reports', 'datasets', 'data']);
  const CODE_RE = /\.(c|m)?[jt]s$/;
  const NEEDLE = /doorRelay|relayFetch|MERCHANT_DOOR_RELAY|createMerchantDoorFetch/;

  function* walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_ANYWHERE.has(entry.name) || (dir === ROOT && SKIP_TOP.has(entry.name))) continue;
        yield* walk(path.join(dir, entry.name));
      } else if (entry.isFile() && CODE_RE.test(entry.name)) {
        yield path.join(dir, entry.name);
      }
    }
  }

  test('only the allowlisted files name the relay', () => {
    const found = [];
    for (const file of walk(ROOT)) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const stat = fs.statSync(file);
      if (stat.size > 4 * 1024 * 1024) continue;
      if (NEEDLE.test(fs.readFileSync(file, 'utf8'))) found.push(rel);
    }
    const outside = found.filter((rel) => !ALLOWED.has(rel));
    assert.deepEqual(outside, [], 'a file outside the allowlist names the merchant door relay');
    for (const rel of ['src/services/doorRelay/relayFetch.js', 'src/services/ucpBuyerAgentClient.js', 'mcp-server/src/shopifyCatalogAttribution.js']) {
      assert.ok(found.includes(rel), `${rel} is expected to wire the relay`);
    }
  });

  test('no allowlisted file is a payment, card or partner-rail module', () => {
    for (const rel of ALLOWED) assert.equal(PAYMENT_RE.test(rel), false, rel);
  });

  test('the relay modules require no payment, card or partner-rail module', () => {
    for (const rel of ['src/services/doorRelay/relayFetch.js', 'src/services/doorRelay/server.js']) {
      const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const required = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
      for (const spec of required) assert.equal(PAYMENT_RE.test(spec), false, `${rel} requires ${spec}`);
    }
  });
});

// THE OUTBOUND TRIPWIRE. This is a TRIPWIRE, not a proof: it reads source, so it sees only the shapes it knows, and a
// call made through a variable it cannot name (an axios instance's `client.get`, a fetch passed in under another
// name) walks past it. KNOWN GAPS: a bare fetch(merchantUrl) in a file that names no merchant path; fetch aliasing
// (`const f = fetch; f(url)`, a fetch handed in as a parameter or option); calls on an http module alias (only the
// binding is pinned, not its calls). What it does do: every merchant-transport primitive and every outbound-call shape below, in
// gateway runtime code (src, mcp-server/src, connectors, safety-kernel/src), is counted per file against a pinned
// list with a reason per file. A NEW site of any shape fails here, and so does one that moves or goes: either way the
// list and its reasons are updated on purpose, and a new merchant-facing call is routed through createMerchantDoorFetch
// (or the buyer client) when the relay must carry it.
describe('merchant-facing outbound tripwire', () => {
  const ROOT = path.join(__dirname, '..');
  const SCAN = ['src', 'mcp-server/src', 'connectors', 'safety-kernel/src'];
  const HTTP_MODULE = String.raw`['"](?:node:)?(?:https?|http2)['"]`;
  const PATTERNS = {
    // createPublicNetworkFetch: the transport that leaves from THIS process's egress.
    direct_transport: /\bcreatePublicNetworkFetch\s*\(/g,
    // The switching transport: direct with the relay off, the relay with it on. Pinned so a new caller is a decision.
    door_fetch: /\bcreateMerchantDoorFetch\s*\(/g,
    pinned_lookup: /\bcreatePublicOnlyLookup\s*\(/g,
    // node:http(s)/http2 called through a module binding: https.request(, nodeHttps.get(, http.request(, http2.connect(
    raw_http: /\b(?:https?|nodeHttps?|http2|nodeHttp2)\.(?:request|get|connect)\s*\(/g,
    // ... reached straight off the require: require('node:https').request
    raw_http_require_member: new RegExp(String.raw`require\(\s*${HTTP_MODULE}\s*\)\s*\.\s*(?:request|get|connect)\b`, 'g'),
    // ... destructured: const { request } = require('https'), const { get: g } = require('node:http')
    raw_http_destructured: new RegExp(String.raw`\{[^}]*\b(?:request|get|connect)\b[^}]*\}\s*=\s*require\(\s*${HTTP_MODULE}\s*\)`, 'g'),
    raw_http_import: new RegExp(String.raw`import\s*\{[^}]*\b(?:request|get|connect)\b[^}]*\}\s*from\s*${HTTP_MODULE}`, 'g'),
    undici: /require\(\s*['"]undici['"]\s*\)|from\s*['"]undici['"]|import\(\s*['"]undici['"]\s*\)|\bundici\.(?:request|fetch|stream|pipeline|connect)\s*\(/g,
    // The http modules bound to ANY name (`const h = require('https'); h.get(...)`): the alias's calls cannot be
    // followed, so the binding itself is pinned.
    http_module_binding: new RegExp(String.raw`(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*require\(\s*${HTTP_MODULE}\s*\)|import\s+(?:\*\s+as\s+)?[A-Za-z_$][\w$]*\s+from\s*${HTTP_MODULE}`, 'g'),
    // Raw sockets: tls.connect / net.connect / net.createConnection, called or passed on (`connect = net.connect`).
    socket_connect: /\b(?:tls|net|nodeTls|nodeNet)\.(?:connect|createConnection)\b/g,
    got: /require\(\s*['"]got['"]\s*\)|from\s*['"]got['"]|import\(\s*['"]got['"]\s*\)/g,
    // Every axios call shape, in every file (merchant path or not).
    axios: /\baxios\s*\.\s*(?:get|post|put|patch|delete|head|options|request)\s*\(|\baxios\s*\(|\baxios\.create\s*\(/g,
    axios_public_lane: /\bcreatePublicUrlFetch\s*\(/g,
  };
  // Files that name a merchant-door path. In those, a bare fetch( whose argument is a merchant-ish URL is counted.
  const MERCHANT_PATH_RE = /\/\.well-known\/ucp|products\.json|\/admin\/api\/|\/api\/ucp\/mcp|\/cart\.js|\.myshopify\.com/;
  const BARE_FETCH_RE = /(?<![\w.$])fetch\s*\(\s*(?:`https:\/\/\$\{|([A-Za-z_$][\w$]*(?:\.[\w$]+)*))/g;
  const MERCHANTISH_ARG_RE = /url|endpoint|origin|host|store|shop|merchant|target|page|domain/i;
  const GENERIC_CALL_RE = /\bglobalThis\.fetch\b|\bglobal\.fetch\b|\baxios\s*\.\s*(?:get|post|put|request|head)\s*\(|\baxios\s*\(|(?<![\w.])fetch\s*\(/;

  // LATER PHASE = merchant-controlled URLs still fetched from the gateway's own egress, on a transport the relay does
  // not speak today (axios: redirects, gzip and decoded-size caps differ). Listed for the PR body; not moved here.
  const EXPECTED = {
    // The transport itself (definition, createMerchantDoorFetch's off branch, the client's off default), its
    // pinned lookup (definition + use), its node:https binding and its one node:https request.
    'src/services/ucpBuyerAgentClient.js': { direct_transport: 3, door_fetch: 1, pinned_lookup: 2, raw_http: 1, http_module_binding: 1 },
    // The relay service's own outbound call (it runs on the relay's egress, not the gateway's), and node:http for its
    // inbound server.
    'src/services/doorRelay/server.js': { direct_transport: 1, http_module_binding: 1 },
    // Isolated guest-browser image only. Private signed inbound HTTP and one
    // merchant HTTPS primitive pinned to the backend-approved public IP.
    // The MCP and gateway processes never import or mount either module.
    'src/guestBrowser/server.js': { http_module_binding: 1 },
    'src/guestBrowser/storefront.js': { http_module_binding: 1, raw_http: 1 },
    // The store-audit browser's CONNECT egress proxy (public DNS only, :443 only): it runs with the store-audit
    // browser job, not in the gateway service.
    'src/services/publicOnlyConnectProxy.js': { http_module_binding: 1, socket_connect: 1 },
    // http/https keep-alive agents for axios.
    'src/http/axiosKeepAlive.js': { http_module_binding: 2 },
    'src/http/axiosKeepAlive.ts': { http_module_binding: 2 },
    // DELIBERATELY DIRECT: merchant webhook keys and agent-platform profiles are not door calls, and a relay outage
    // would turn every webhook into profile_unreachable.
    'src/services/ucpSignatureVerifier.js': { direct_transport: 1 },
    // direct_transport: LATER PHASE, the AgenPaz product image fetcher (src/agenpas/productImage.js) wired here.
    // door_fetch: the shop.json currency read. axios: backend, model and vendor APIs (sampled, not audited per call).
    // merchant_fetch: the Gemini OpenAI-compatible client's fetch(url) (not a merchant). http_module_binding: the
    // http/https keep-alive agents.
    'src/server.js': { direct_transport: 1, door_fetch: 1, axios: 16, merchant_fetch: 1, http_module_binding: 2 },
    'src/services/magentoGuestCart.js': { door_fetch: 1 },
    'src/services/magentoShopper.js': { door_fetch: 1 },
    'src/services/cafe24GlobalCatalog.js': { door_fetch: 1 },
    'src/services/liveMerchantSearchPrice.js': { door_fetch: 1 },
    // SHOPLINE product and variant verification must follow the merchant relay switch.
    'src/services/shoplineLiveLookup.js': { door_fetch: 1 },
    'src/services/shopifyVariantResolver.js': { door_fetch: 1 },
    'mcp-server/src/federatedStorefront.js': { door_fetch: 1 }, // One merchant's localized product query.
    'src/services/storefrontProductPage.js': { door_fetch: 1 },
    'src/selection/productOptions.js': { door_fetch: 1 },
    // LATER PHASE: the aurora BFF product-URL lane (axios, decoded-size cap, gzip): its fence and its one use.
    'src/services/publicUrlFetch.js': { pinned_lookup: 2, axios_public_lane: 1, http_module_binding: 2 },
    // axios_public_lane: LATER PHASE (above). raw_http: the Gemini REST API. axios: backend, model, vendor (a
    // scraping API) and upload calls (sampled, not audited per call). http_module_binding: the https module behind
    // the Gemini REST request.
    'src/auroraBff/routes.js': { axios_public_lane: 1, raw_http: 1, axios: 16, http_module_binding: 1 },
    // LATER PHASE: image URLs (may be a store CDN) fetched for the model; the rest are model API calls.
    'src/llm/provider.js': { axios: 4 },
    'src/llm/provider.ts': { axios: 3 }, // TypeScript twin of the above
    // LATER PHASE, with the lane above: the reco backfill's brand-domain guess probe (background job). It dials store
    // domains guessed from model-named brands, so it belongs on the relay's egress in the end, but it cannot move as it
    // is: it reads only where a redirect chain LANDS (the relay returns a 3xx unfollowed) and allows 5 MiB decoded (the
    // relay's body cap is 1 MiB). Until then it leaves from the gateway's own egress, behind the public-only fence.
    'src/auroraBff/recoAlternativesAuthorityBackfill.js': { axios_public_lane: 1 },
    // LATER PHASE: an external offer's canonical (store) URL read with axios.
    'src/layer3/external/externalOfferResolver.js': { axios: 1 },
    'src/layer3/external/externalOfferResolver.ts': { axios: 1 },
    // LATER PHASE: external seed images (store CDNs) cached with axios.
    'src/services/externalSeedImageCache.js': { axios: 2 },
    // Our backend's invoke / search / resolve APIs.
    'src/recommend/index.js': { axios: 1 },
    'src/auroraBff/usecases/recoHybridResolveCandidates.js': { axios: 3 },
    'src/layer3/buildKitPlan.js': { axios: 2 },
    'src/layer3/retrieval/getCandidates.js': { axios: 1 },
    'src/layer3/retrieval/getCandidates.ts': { axios: 1 },
    'src/services/productGroundingResolver.js': { axios: 1 },
    'src/services/categories.js': { axios: 1 },
    'src/services/externalSeedAttributionStamp.js': { axios: 1 },
    'src/modules/execution/commerce_resolution/index.js': { axios: 1 },
    'src/services/discoveryFeed.js': { axios: 1 },
    'src/auroraBff/authStore.js': { axios: 2 },
    // Model, decision and social-source service APIs.
    'src/auroraBff/auroraDecisionClient.js': { axios: 1 },
    'src/auroraBff/socialSourceAdapter.js': { axios: 1 },
    'src/findProductsMulti/rerankLlm.js': { axios: 1 },
    'src/findProductsMulti/intentLlm.js': { axios: 1 },
    'src/services/embeddings.js': { axios: 1 },
  };
  // Files whose code names a merchant-door path AND makes a generic fetch/axios call.
  const EXPECTED_GENERIC = [
    // Serves our own /.well-known/ucp routes; its merchant admin read (shop.json) is on createMerchantDoorFetch.
    'src/server.js',
    // The client's token exchange (global fetch to the configured token endpoint) and its own profile URL helpers.
    'src/services/ucpBuyerAgentClient.js',
    // The catalog and its token endpoint, through attributionFetch (the relay when on).
    'mcp-server/src/shopifyCatalogAttribution.js',
    // LATER PHASE: legacy Shopify admin connector (globalThis.fetch); not required by gateway runtime code.
    'connectors/shopify/ShopifyConnector.js',
  ];

  function codeText(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => {
      const t = line.trim();
      return !(t.startsWith('*') || t.startsWith('//') || t.startsWith('/*'));
    }).join('\n');
  }
  function* walkCode(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) yield* walkCode(full);
      else if (entry.isFile() && /\.(c|m)?[jt]s$/.test(entry.name)) yield full;
    }
  }
  /** Counts for one source text (exported to the mutant check through the test below). */
  function countsOf(text) {
    const out = {};
    for (const [name, re] of Object.entries(PATTERNS)) {
      const n = (text.match(re) || []).length;
      if (n) out[name] = n;
    }
    if (MERCHANT_PATH_RE.test(text)) {
      let n = 0;
      for (const m of text.matchAll(BARE_FETCH_RE)) if (m[1] === undefined || MERCHANTISH_ARG_RE.test(m[1])) n += 1;
      if (n) out.merchant_fetch = n;
    }
    return out;
  }
  function scan() {
    const counts = {};
    const generic = [];
    for (const root of SCAN) {
      for (const file of walkCode(path.join(ROOT, root))) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        const text = codeText(file);
        const c = countsOf(text);
        if (Object.keys(c).length) counts[rel] = c;
        if (MERCHANT_PATH_RE.test(text) && GENERIC_CALL_RE.test(text)) generic.push(rel);
      }
    }
    return { counts, generic: generic.sort() };
  }

  test('every outbound shape is where the tripwire says, and nowhere else', () => {
    const { counts } = scan();
    assert.deepEqual(counts, EXPECTED,
      'an outbound call was added, moved or removed: route a merchant-facing one through createMerchantDoorFetch (or '
      + 'the buyer client) when the relay must carry it, and update this tripwire with the reason either way');
  });

  test('the files that pair a merchant-door path with a generic fetch/axios call are the pinned ones', () => {
    assert.deepEqual(scan().generic, [...EXPECTED_GENERIC].sort());
  });

  test('each pattern trips on the shape it is for (and a comment does not)', () => {
    const cases = [
      ['direct_transport', 'const f = createPublicNetworkFetch();'],
      ['raw_http', 'https.request(u, o, cb);'],
      ['raw_http', 'http.get(u, cb);'],
      ['raw_http_require_member', "const req = require('node:https').request(u);"],
      ['raw_http_require_member', 'require("http").get(u);'],
      ['raw_http_destructured', "const { request } = require('node:https');"],
      ['raw_http_destructured', "const { get: httpGet } = require('http');"],
      ['raw_http_import', "import { request } from 'node:https';"],
      ['undici', "const undici = require('undici');"],
      ['undici', "import { request } from 'undici';"],
      ['undici', 'await undici.request(u);'],
      ['axios', 'await axios.get(u);'],
      ['http_module_binding', "const h = require('https'); h.get(u);"],
      ['http_module_binding', "let client = require('node:http');"],
      ['http_module_binding', "import * as h from 'node:https';"],
      ['socket_connect', 'tls.connect({ host, port: 443 });'],
      ['socket_connect', 'net.connect(443, host);'],
      ['socket_connect', 'net.createConnection({ host });'],
      ['got', "const got = require('got');"],
      ['got', "import got from 'got';"],
      ['axios', 'await axios({ url: u });'],
    ];
    for (const [name, line] of cases) assert.equal(countsOf(line)[name], 1, `${name}: ${line}`);
    assert.equal(countsOf('const p = "/products.json"; await fetch(storeUrl);').merchant_fetch, 1);
    assert.equal(countsOf('const p = "/products.json"; await fetch(`https://${host}/x`);').merchant_fetch, 1);
    assert.equal(countsOf('await fetch(storeUrl);').merchant_fetch, undefined, 'only in files with merchant paths');
    assert.equal(countsOf('const p = "/products.json"; await fetch(BACKEND_BASE);').merchant_fetch, undefined);
    assert.deepEqual(countsOf(codeTextOfLines(['// https.request(u)', ' * axios.get(u)'])), {});
  });
  function codeTextOfLines(lines) {
    return lines.filter((l) => !(l.trim().startsWith('*') || l.trim().startsWith('//'))).join('\n');
  }

  test('no payment, card or partner-rail module holds a pinned merchant transport', () => {
    const MERCHANT_KEYS = ['direct_transport', 'door_fetch', 'pinned_lookup', 'axios_public_lane'];
    for (const [rel, counts] of Object.entries(EXPECTED)) {
      if (MERCHANT_KEYS.some((k) => counts[k])) assert.equal(PAYMENT_RE_TRIPWIRE.test(rel), false, rel);
    }
  });
  const PAYMENT_RE_TRIPWIRE = /reap|evonet|visa|agenpa[sz]|a2a|card|payment|psp|stripe|adyen/i;
});

describe('the UCP signature verifier never uses the relay', () => {
  const nodeCrypto = require('node:crypto');
  const { signUcpRequest } = require('../src/services/ucpBuyerAgentClient');
  const { createUcpSignatureVerifier } = require('../src/services/ucpSignatureVerifier');
  const PROFILE = 'https://platform.example/.well-known/ucp-agent';
  const HOST = 'ucp.pivota.cc';
  const KID = 'platform-test-key-1';

  test('with MERCHANT_DOOR_RELAY=on and a valid URL, its key fetch goes direct and the signature verifies', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => { throw new Error('the verifier must not reach the relay'); });
    const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'ES256' };
    const profileBody = JSON.stringify({ ucp: { version: '2026-04-08' }, signing_keys: [jwk] });
    // The direct transport's socket layer: answer the profile.
    nodeHttps.request = (url, opts, onResponse) => {
      httpsCalls.push({ hostname: url.hostname, headers: opts.headers });
      const request = new EventEmitter();
      request.write = () => true;
      request.destroy = () => {};
      request.end = () => process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = { 'content-type': 'application/json' };
        response.resume = () => {};
        onResponse(response);
        response.emit('data', Buffer.from(profileBody));
        response.emit('end');
      });
      return request;
    };
    const url = `https://${HOST}/ucp/mcp`;
    const bodyString = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'search_catalog', arguments: { meta: { 'ucp-agent': { profile: PROFILE } }, query: 'serum' } },
    });
    const ucpAgentValue = `profile="${PROFILE}"`;
    const now = Math.floor(Date.now() / 1000);
    const { headers: sig } = signUcpRequest({
      method: 'POST', url, bodyString, ucpAgentValue, keyObject: privateKey, keyid: KID, created: now, expires: now + 300,
    });
    const req = {
      method: 'POST', originalUrl: '/ucp/mcp',
      headers: { host: HOST, ...sig, 'content-type': 'application/json', 'ucp-agent': ucpAgentValue },
    };
    const verifier = createUcpSignatureVerifier({ env: {}, dnsLookup: PUBLIC_LOOKUP, trustedProfiles: [PROFILE] });
    const result = await verifier.verifyRequest(req, { rawBody: Buffer.from(bodyString) });
    assert.equal(result.verified, true, result.reason);
    assert.deepEqual(httpsCalls.map((c) => c.hostname), ['platform.example'], 'the key fetch went direct');
    assert.equal(relayHops().length, 0, 'no relay hop');
    assert.equal(fetchCalls.length, 0, 'not even a metadata call');
  });
});

describe('moved merchant reads follow the switch', () => {
  const { createMerchantDoorFetch } = require('../src/services/ucpBuyerAgentClient');

  test('createMerchantDoorFetch off: the pinned node:https transport; on: the relay, with the caller budget', async () => {
    const doorFetch = createMerchantDoorFetch(PUBLIC_LOOKUP, { timeoutMs: 2500 });
    await assert.rejects(doorFetch('https://merchant.example/products/x.json'), { code: 'ECONNRESET' });
    assert.equal(httpsCalls.length, 1);
    assert.equal(fetchCalls.length, 0);
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: { ok: true } }));
    const res = await doorFetch('https://merchant.example/products/x.json', { headers: { accept: 'application/json' } });
    assert.equal(res.status, 200);
    assert.equal(httpsCalls.length, 1, 'no new direct socket');
    const [hop] = relayHops();
    const payload = JSON.parse(hop.init.body);
    assert.equal(payload.url, 'https://merchant.example/products/x.json');
    assert.equal(payload.timeout_ms, 2500);
    assert.deepEqual(payload.headers, [['accept', 'application/json']]);
  });

  test('createMerchantDoorFetch on: the local pre-flight still refuses before any hop', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: {} }));
    const doorFetch = createMerchantDoorFetch();
    await assert.rejects(doorFetch('https://169.254.169.254/x'), { code: 'PIVOTA_SSRF_LITERAL' });
    await assert.rejects(doorFetch('https://metadata.google.internal/x'), { code: 'PIVOTA_SSRF_NAME' });
    await assert.rejects(doorFetch('http://merchant.example/x'), /must be https/);
    await assert.rejects(doorFetch('https://u:p@merchant.example/x'), /userinfo/);
    assert.equal(fetchCalls.length, 0);
    assert.equal(httpsCalls.length, 0);
  });

  test('createMerchantDoorFetch on + no URL: refuses, nothing goes out', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    const doorFetch = createMerchantDoorFetch(PUBLIC_LOOKUP, { logger: { warn() {} } });
    await assert.rejects(doorFetch('https://merchant.example/x'), { code: 'PIVOTA_RELAY_UNCONFIGURED' });
    assert.equal(fetchCalls.length + httpsCalls.length, 0);
  });

  test('SHOPLINE Lookup follows the relay switch without losing its signed request or time budget', async () => {
    const { createShoplineLookup } = require('../src/services/shoplineLiveLookup');
    const { generateKeyPairSync, createHash } = require('node:crypto');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = 'shopline-test';
    const agentProfile = 'https://agent.example/.well-known/ucp-agent-feed/chanceai';
    const env = {
      UCP_AGENT_PUBLISH_JWKS: '1',
      UCP_AGENT_SIGNING_KEY_ID: kid,
      UCP_AGENT_SIGNING_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      UCP_AGENT_FEED_PROFILES_JSON: JSON.stringify([{
        slug: 'chanceai', enabled: true, profile_url: agentProfile,
        public_jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig' },
      }]),
      RECALL_SHOPLINE_LOOKUP_ENABLED: 'on',
      RECALL_SHOPLINE_LOOKUP_HOSTS: 'catalog.example',
    };
    const client = createShoplineLookup({ env, lookup: PUBLIC_LOOKUP });
    const args = {
      agentSlug: 'chanceai', agentProfile, lookupEndpoint: 'https://catalog.example/v1/lookup',
      market: 'US', currency: 'USD', timeoutMs: 850,
      candidates: [{ merchant_id: 'm1', product_id: 'p1', variant_ids: ['v1'] }],
    };
    await assert.rejects(client.lookupBatch(args), { code: 'SHOPLINE_LOOKUP_LIVE_DISPATCH_DISABLED' });
    assert.equal(httpsCalls.length + fetchCalls.length, 0);

    env.RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED = 'on';
    await assert.rejects(client.lookupBatch(args), { code: 'ECONNRESET' });
    assert.equal(httpsCalls.length, 1);
    assert.equal(httpsCalls[0].hostname, 'catalog.example');
    assert.equal(fetchCalls.length, 0);

    process.env.MERCHANT_DOOR_RELAY = 'on';
    await assert.rejects(client.lookupBatch(args), { code: 'PIVOTA_RELAY_UNCONFIGURED' });
    assert.equal(httpsCalls.length, 1, 'a missing relay URL cannot trigger direct fallback');
    assert.equal(fetchCalls.length, 0);

    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: { items: [] } }));
    assert.deepEqual(await client.lookupBatch(args), { status: 200, items: [] });
    assert.equal(httpsCalls.length, 1, 'no direct socket while the relay is on');
    assert.equal(relayHops().length, 1);
    const payload = JSON.parse(relayHops()[0].init.body);
    assert.equal(payload.url, args.lookupEndpoint);
    assert.equal(payload.method, 'POST');
    assert.equal(payload.timeout_ms, args.timeoutMs);
    const body = Buffer.from(payload.body_b64, 'base64');
    assert.deepEqual(JSON.parse(body.toString()), { market: 'US', currency: 'USD', items: args.candidates });
    const headers = Object.fromEntries(payload.headers);
    assert.equal(headers['ucp-agent'], `profile="${agentProfile}"`);
    assert.match(headers['signature-input'], /"ucp-agent"/);
    assert.ok(headers.signature);
    assert.equal(headers['content-digest'], `sha-256=:${createHash('sha256').update(body).digest('base64')}:`);
    assert.equal(headers.authorization, undefined);
  });

  test('the buyer client sends its per-call budget (default 15 s) to the relay', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: { ucp: {} } }));
    await createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0 }).discoverEndpoint('https://merchant.example');
    await createUcpBuyerAgentClient({ forceAnonymous: true, retryAttempts: 0, timeoutMs: 2500 }).discoverEndpoint('https://merchant.example');
    assert.deepEqual(relayHops().map((h) => JSON.parse(h.init.body).timeout_ms), [15000, 2500]);
  });

  test('storefrontProductPage\'s default fetch goes through the relay when on', async () => {
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ json: { product: { variants: [{ id: 1 }] } } }));
    const { readStorefrontProductPage } = require('../src/services/storefrontProductPage');
    await readStorefrontProductPage('https://shop-one.example/products/relay-wiring-handle');
    assert.equal(httpsCalls.length, 0);
    assert.equal(relayHops().length >= 1, true);
    assert.equal(new URL(JSON.parse(relayHops()[0].init.body).url).hostname, 'shop-one.example');
  });

  test('shopifyVariantResolver\'s products.json read goes through the relay when on, and directly when off', async () => {
    const { resolveVariantViaProductsJson } = require('../src/services/shopifyVariantResolver');
    await resolveVariantViaProductsJson({ brandDomain: 'shop-two.example', handle: 'h' }, { maxPages: 1, timeoutMs: 1000 });
    assert.equal(httpsCalls.length > 0, true, 'off: the pinned transport');
    assert.equal(fetchCalls.length, 0);
    httpsCalls.length = 0;
    process.env.MERCHANT_DOOR_RELAY = 'on';
    process.env.MERCHANT_DOOR_RELAY_URL = RELAY;
    stubFetch(() => ({ status: 404, json: {} }));
    await resolveVariantViaProductsJson({ brandDomain: 'shop-two.example', handle: 'h' }, { maxPages: 1, timeoutMs: 1000 });
    assert.equal(httpsCalls.length, 0);
    assert.equal(relayHops().length > 0, true);
    for (const hop of relayHops()) assert.equal(new URL(JSON.parse(hop.init.body).url).hostname, 'shop-two.example');
  });
});
