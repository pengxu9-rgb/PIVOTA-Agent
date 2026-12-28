'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const express = require('express');

const {
  SHARED_BUDGET_NAMESPACE,
  SHARED_RPS_KEY,
  DEFAULT_RPS_LIMIT,
  DEFAULT_BREAKER_FAILURES,
  DEFAULT_BREAKER_OPEN_MS,
  DEFAULT_MAX_RETRY_AFTER_MS,
  sharedBudgetEnabled,
  resolveSharedBudgetConfig,
  parseRetryAfterMs,
  createShopifyCatalogSharedBudget,
} = require('../src/services/shopifyCatalogSharedBudget');
const { mountShoppingAgentDiscovery, PATH } = require('../src/services/shoppingAgentDiscovery');

const REPO_ROOT = path.resolve(__dirname, '..');
const SECRET = 'fixture'.repeat(7);
const TOKEN = 'https://api.shopify.com/auth/access_token';
const PDP = 'https://www.shop.example.org/products/unseen?variant=42&_gsid=abc&utm_source=shopify&utm_medium=catalog';
const GID = 'gid://shopify/ProductVariant/42';
const PRODUCT = 'gid://shopify/p/Abc-12';
const payload = { market: 'US', query: 'Supergoop! Unseen Sunscreen SPF 50 1.7 fl oz' };
const variant = {
  id: GID + '?shcgid=foo&shclid=bar',
  title: '1.7 fl oz',
  url: PDP,
  seller: { domain: 'beauty.myshopify.com', url: 'https://shop.example.org', name: 'Example Beauty' },
  options: [{ name: 'Size', label: '1.7 fl oz' }],
  price: { amount: 3800, currency: 'USD' },
  availability: { available: true },
};
const product = { id: PRODUCT, title: 'Supergoop! Unseen Sunscreen SPF 50', brand: 'Supergoop!', variants: [variant] };
const ok = (products = [product]) => Response.json({ result: { structuredContent: { ucp: { status: 'success' }, products } } });

function createCountingStore(baseStore) {
  const calls = [];
  return {
    calls,
    async incrementCounterBelow(key, limit, opts) {
      calls.push({ key, limit, opts });
      return baseStore.incrementCounterBelow(key, limit, opts);
    },
  };
}

async function loadInMemoryKvStore(now) {
  const { InMemoryKvStore } = await import('../safety-kernel/src/stores.js');
  return new InMemoryKvStore({ now });
}

function mountFixture({ env = {}, answer = () => ok(), ...options } = {}) {
  const calls = [];
  const app = express();
  mountShoppingAgentDiscovery(app, {
    env: {
      PIVOTA_ENV: 'production',
      SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED: '1',
      SHOPPING_AGENT_DISCOVERY_SECRET: SECRET,
      SHOPIFY_CATALOG_CLIENT_ID: 'fixture-id',
      SHOPIFY_CATALOG_CLIENT_SECRET: 'fixture-secret',
      ...env,
    },
    blockedHost: () => false,
    queryWithheld: () => false,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url === TOKEN) return Response.json({ access_token: 'fake-token' });
      return answer(url, init, calls.length);
    },
    ...options,
  });
  const post = (body = payload) => new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body), 'utf8');
    const req = Readable.from([raw]);
    req.method = 'POST';
    req.url = PATH;
    req.originalUrl = PATH;
    req.path = PATH;
    req.headers = {
      authorization: 'Bearer ' + SECRET,
      'content-type': 'application/json',
      'content-length': String(raw.length),
      host: 'gateway.internal',
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    req.connection = req.socket;
    req.get = (name) => req.headers[String(name).toLowerCase()];

    const resHeaders = new Map();
    const chunks = [];
    const res = Object.assign(new (require('node:events').EventEmitter)(), {
      statusCode: 200,
      headersSent: false,
      destroyed: false,
      finished: false,
      writableEnded: false,
      locals: {},
      setHeader(k, v) { resHeaders.set(String(k).toLowerCase(), v); },
      getHeader(k) { return resHeaders.get(String(k).toLowerCase()); },
      removeHeader(k) { resHeaders.delete(String(k).toLowerCase()); },
      getHeaders() { return Object.fromEntries(resHeaders); },
      set(k, v) { res.setHeader(k, v); return res; },
      status(code) { res.statusCode = code; return res; },
      sendStatus(code) {
        res.statusCode = code;
        return res.end(require('node:http').STATUS_CODES[code] || String(code));
      },
      json(data) {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(data));
      },
      write(chunk) {
        if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      },
      end(chunk) {
        if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        res.headersSent = true;
        res.finished = true;
        res.writableEnded = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
        res.emit('finish');
        res.emit('close');
        resolve({ status: res.statusCode, text, body: parsed, headers: Object.fromEntries(resHeaders) });
        return res;
      },
    });

    app.handle(req, res, (err) => {
      if (err) reject(err);
      else resolve({ status: 404, text: 'Not Found', body: undefined, headers: Object.fromEntries(resHeaders) });
    });
  });
  return { calls, post };
}

test('config bounds and Retry-After parsing clamp safely and default to soft 15s stop', () => {
  assert.equal(sharedBudgetEnabled({}), false);
  assert.equal(sharedBudgetEnabled({ SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: 'true' }), false);
  assert.equal(sharedBudgetEnabled({ SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1' }), true);

  assert.deepEqual(resolveSharedBudgetConfig({}), {
    rpsLimit: DEFAULT_RPS_LIMIT,
    breakerFailures: DEFAULT_BREAKER_FAILURES,
    breakerOpenMs: DEFAULT_BREAKER_OPEN_MS,
    maxRetryAfterMs: DEFAULT_MAX_RETRY_AFTER_MS,
  });

  assert.deepEqual(resolveSharedBudgetConfig({
    SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '500',
    SHOPIFY_CATALOG_BREAKER_FAILURES: '99',
    SHOPIFY_CATALOG_BREAKER_OPEN_MS: '500',
    SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS: '999999',
  }), {
    rpsLimit: 100,
    breakerFailures: 20,
    breakerOpenMs: 1000,
    maxRetryAfterMs: 300000,
  });

  assert.deepEqual(resolveSharedBudgetConfig({
    SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '0',
    SHOPIFY_CATALOG_BREAKER_FAILURES: '-2',
    SHOPIFY_CATALOG_BREAKER_OPEN_MS: '15s',
    SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS: 'NaN',
  }), {
    rpsLimit: 1,
    breakerFailures: 3,
    breakerOpenMs: 15000,
    maxRetryAfterMs: 60000,
  });

  assert.equal(parseRetryAfterMs('5', 1000), 5000);
  assert.equal(parseRetryAfterMs('0', 1000), undefined);
  assert.equal(parseRetryAfterMs('-4', 1000), undefined);
  assert.equal(parseRetryAfterMs('bad-value', 1000), undefined);
  assert.equal(parseRetryAfterMs(new Date(11000).toUTCString(), 1000), 10000);
  assert.equal(parseRetryAfterMs(new Date(500).toUTCString(), 1000), undefined);
});

test('two callers sharing one KvStore enforce a fleet-wide RPS cap and shed bursts locally', async () => {
  let clock = 1000;
  const now = () => clock;
  const baseStore = await loadInMemoryKvStore(now);
  const storeA = createCountingStore(baseStore);
  const storeB = createCountingStore(baseStore);

  const callerA = createShopifyCatalogSharedBudget({
    env: { SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '2' },
    store: storeA,
    now,
  });
  const callerB = createShopifyCatalogSharedBudget({
    env: { SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '2' },
    store: storeB,
    now,
  });

  assert.equal(await callerA.reserve(), true);
  assert.equal(await callerB.reserve(), true);
  // Third call in the same second hits the shared cap and is refused.
  assert.equal(await callerA.reserve(), false);
  assert.equal(storeA.calls.length, 2);
  assert.equal(storeB.calls.length, 1);
  assert.deepEqual(storeA.calls[0], { key: SHARED_RPS_KEY, limit: 2, opts: { ttlMs: 1000 } });

  // Local burst-shedding avoids touching the store during the 200ms shed window.
  clock += 50;
  assert.equal(await callerA.reserve(), false);
  assert.equal(storeA.calls.length, 2);

  // callerB already saw count === limit (2), so it sheds locally for the full 1000ms window.
  clock += 300;
  assert.equal(await callerB.reserve(), false);
  assert.equal(storeB.calls.length, 1);

  // Once the 1000ms window expires (InMemoryKvStore expires strictly past expiresAt), capacity returns.
  clock = 2001;
  assert.equal(await callerA.reserve(), true);
  assert.equal(storeA.calls.length, 3);
});

test('concurrent local burst past rpsLimit sheds locally before touching Postgres and missing DB fails closed', async () => {
  let clock = 5000;
  let storeQueries = 0;
  let releaseQuery;
  const gate = new Promise((resolve) => { releaseQuery = resolve; });
  const slowStore = {
    async incrementCounterBelow() {
      storeQueries += 1;
      await gate;
      return 1;
    },
  };

  const budget = createShopifyCatalogSharedBudget({
    env: { SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '1' },
    store: slowStore,
    now: () => clock,
  });

  const p1 = budget.reserve();
  const p2 = budget.reserve();
  const p3 = budget.reserve();
  assert.equal(await p2, false);
  assert.equal(await p3, false);
  assert.equal(storeQueries, 1);
  releaseQuery();
  assert.equal(await p1, true);

  // Missing DB always throws quota_unavailable instead of silently allowing or flipping to 429.
  const noDb = createShopifyCatalogSharedBudget({ getDb: () => null, now: () => clock });
  await assert.rejects(() => noDb.reserve(), /quota_unavailable/);
  await assert.rejects(() => noDb.reserve(), /quota_unavailable/);
});

test('soft circuit-breaker opens for 15s after 3 consecutive failures, honors clamped Retry-After on 429, and resets on success', async () => {
  let clock = 10_000;
  const now = () => clock;
  const baseStore = await loadInMemoryKvStore(now);
  const store = createCountingStore(baseStore);

  const budget = createShopifyCatalogSharedBudget({
    env: {},
    store,
    now,
  });

  assert.equal(budget.isOpen(), false);
  assert.equal(budget.recordFailure({ status: 503 }).opened, false);
  assert.equal(budget.recordFailure({ status: 502 }).opened, false);
  const opened = budget.recordFailure({ status: 504 });
  assert.equal(opened.opened, true);
  assert.equal(opened.delayMs, 15_000);
  assert.equal(budget.isOpen(), true);
  // While open, reserve sheds locally without touching the store.
  assert.equal(await budget.reserve(), false);
  assert.equal(store.calls.length, 0);

  // Closes after 15s (not 60s).
  clock += 14_999;
  assert.equal(budget.isOpen(), true);
  clock += 1;
  assert.equal(budget.isOpen(), false);
  assert.equal(await budget.reserve(), true);
  assert.equal(store.calls.length, 1);

  // 429 opens immediately with clamped Retry-After, and shorter failures do not shrink an active window.
  const rateLimited = budget.recordFailure({ status: 429, retryAfterMs: 120_000 });
  assert.equal(rateLimited.opened, true);
  assert.equal(rateLimited.delayMs, 60_000);
  const shorter = budget.recordFailure({ status: 429, retryAfterMs: 5_000 });
  assert.equal(shorter.openUntilMs, rateLimited.openUntilMs);

  // Success resets both openUntilMs and consecutiveFailures.
  budget.recordSuccess();
  assert.equal(budget.isOpen(), false);
  assert.equal(budget.getState().consecutiveFailures, 0);

  // 429 without Retry-After uses configured soft stop (15s default).
  const noHeader = budget.recordFailure({ status: 429 });
  assert.equal(noHeader.delayMs, 15_000);

  // Custom ceiling up to 300s is respected on 429.
  const extended = createShopifyCatalogSharedBudget({
    env: { SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS: '300000', SHOPIFY_CATALOG_BREAKER_OPEN_MS: '60000' },
    store,
    now,
  });
  assert.equal(extended.recordFailure({ status: 429, retryAfterMs: 999_000 }).delayMs, 300_000);
  extended.recordSuccess();
  assert.equal(extended.recordFailure({ status: 429 }).delayMs, 60_000);
});

test('shoppingAgentDiscovery uses legacy createBudget when flag is off and shared budget + soft breaker when flag is 1', async () => {
  // Default-off path persists under legacy namespace/key ('shopping_agent_discovery', 'shopify') and never calls shared breaker.
  const legacyArgs = [];
  const legacyGetDb = () => ({
    async query(sql, params) {
      assert.match(sql, /INSERT INTO commerce_kv/);
      legacyArgs.push(params);
      return { rows: [{ count: '1' }] };
    },
  });
  let legacyAttempts = 0;
  const legacy = mountFixture({
    env: {},
    getDb: legacyGetDb,
    answer: () => {
      legacyAttempts += 1;
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '5' } });
    },
  });
  assert.equal((await legacy.post()).status, 429);
  assert.deepEqual(legacyArgs[0].slice(0, 2), ['shopping_agent_discovery', 'shopify']);
  assert.equal(legacyAttempts, 1);

  // Opt-in path persists under ('shopify_global_catalog_budget', 'shopify_rps') and skips Shopify while breaker is open.
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const sharedArgs = [];
    const sharedGetDb = () => ({
      async query(sql, params) {
        assert.match(sql, /INSERT INTO commerce_kv/);
        sharedArgs.push(params);
        return { rows: [{ count: '1' }] };
      },
    });
    const sharedBudget = createShopifyCatalogSharedBudget({
      env: {
        SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1',
        SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10',
        SHOPIFY_CATALOG_BREAKER_OPEN_MS: '15000',
      },
      getDb: sharedGetDb,
      now: () => clock,
    });
    let mode = '429';
    const enabledFixture = mountFixture({
      env: {
        SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1',
        SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10',
      },
      sharedBudget,
      answer: () => {
        if (mode === '429') return new Response('limited', { status: 429, headers: { 'Retry-After': '5' } });
        if (mode === '503') return new Response('down', { status: 503 });
        return ok();
      },
    });

    // 429 opens the shared breaker for 5s (Retry-After).
    assert.equal((await enabledFixture.post()).status, 429);
    assert.deepEqual(sharedArgs[0].slice(0, 2), [SHARED_BUDGET_NAMESPACE, SHARED_RPS_KEY]);
    assert.equal(sharedBudget.isOpen(), true);
    assert.equal(sharedBudget.getState().openUntilMs, clock + 5000);
    const callsAfter429 = enabledFixture.calls.length;

    // Requests during the 5s soft stop return 429 without touching Postgres or Shopify.
    clock += 1000;
    assert.equal((await enabledFixture.post()).status, 429);
    assert.equal(sharedArgs.length, 1);
    assert.equal(enabledFixture.calls.length, callsAfter429);

    // After 5s, a 200 resets the breaker and succeeds.
    clock += 4001;
    mode = '200';
    assert.equal((await enabledFixture.post()).status, 200);
    assert.equal(sharedBudget.isOpen(), false);
    assert.equal(sharedBudget.getState().consecutiveFailures, 0);

    // Three consecutive 503s open the breaker for 15s (not 60s).
    mode = '503';
    assert.equal((await enabledFixture.post()).status, 503);
    assert.equal(sharedBudget.isOpen(), false);
    assert.equal(sharedBudget.getState().consecutiveFailures, 1);
    assert.equal((await enabledFixture.post()).status, 503);
    assert.equal(sharedBudget.isOpen(), false);
    assert.equal(sharedBudget.getState().consecutiveFailures, 2);
    assert.equal((await enabledFixture.post()).status, 503);
    assert.equal(sharedBudget.isOpen(), true);
    assert.equal(sharedBudget.getState().openUntilMs, clock + 15_000);

    // Default wiring (only env + getDb passed, matching src/server.js) creates the shared budget automatically.
    const autoArgs = [];
    const autoFixture = mountFixture({
      env: {
        SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1',
        SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10',
      },
      getDb: () => ({
        async query(sql, params) {
          assert.match(sql, /INSERT INTO commerce_kv/);
          autoArgs.push(params);
          return { rows: [{ count: '1' }] };
        },
      }),
      answer: () => new Response('limited', { status: 429 }),
    });
    assert.equal((await autoFixture.post()).status, 429);
    assert.deepEqual(autoArgs[0].slice(0, 2), [SHARED_BUDGET_NAMESPACE, SHARED_RPS_KEY]);
    const autoCallsAfter429 = autoFixture.calls.length;
    clock += 1000;
    assert.equal((await autoFixture.post()).status, 429);
    assert.equal(autoArgs.length, 1);
    assert.equal(autoFixture.calls.length, autoCallsAfter429);

    // Missing DB under flag=1 fails closed (503) without opening the Shopify breaker.
    const noDbBudget = createShopifyCatalogSharedBudget({
      env: { SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1' },
      getDb: () => null,
      now: () => clock,
    });
    const noDbFixture = mountFixture({
      env: { SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1' },
      sharedBudget: noDbBudget,
    });
    assert.equal((await noDbFixture.post()).status, 503);
    assert.equal(noDbBudget.isOpen(), false);
    assert.equal(noDbBudget.getState().consecutiveFailures, 0);
    assert.equal(noDbFixture.calls.length, 0);
  } finally {
    Date.now = realNow;
  }
});

test('dead file replyComposer.js remains removed while imported product_query_service.py is retained', () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'src/findProductsMulti/replyComposer.js')),
    false,
    'src/findProductsMulti/replyComposer.js must remain removed',
  );
  // services/product_query_service.py is imported by routes/agent_shop_gateway.py:29 and must not be removed alone.
  const gatewayPy = fs.readFileSync(path.join(REPO_ROOT, 'routes/agent_shop_gateway.py'), 'utf8');
  assert.match(gatewayPy, /from services\.product_query_service import get_products_hybrid/);
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'services/product_query_service.py')),
    true,
    'services/product_query_service.py must remain while routes/agent_shop_gateway.py imports it',
  );
});
