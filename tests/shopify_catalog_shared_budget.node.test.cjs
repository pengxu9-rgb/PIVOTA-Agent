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

test('globalCatalogServeDoor and shoppingAgentDiscovery share one KvStore budget, breaker state, and never fail search_catalog', async () => {
  const serveMod = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { HostCommerceError } = await import('../mcp-server/src/hostCommerceError.js');
  const LISTED = 'agent_0123456789abcdef';
  const OWN_ANSWER = Object.freeze({
    status: 'success',
    products: [{ product_id: 'own_1', title: 'Inner result', price: 20, currency: 'USD', url: 'https://own.example.org/products/own-1' }],
    total: 1,
  });
  const mcpCatalogProduct = {
    id: PRODUCT,
    title: 'Shared Budget Sunscreen',
    brand: 'Supergoop!',
    variants: [{
      id: GID,
      source_id: GID + '?shcgid=foo&shclid=bar',
      title: '1.7 fl oz',
      url: PDP,
      seller: { id: 'gid://shopify/Shop/1', domain: 'shop.example.org', url: 'https://shop.example.org', name: 'Example Beauty' },
      options: [{ name: 'Size', label: '1.7 fl oz' }],
      price: { amount: 3800, currency: 'USD' },
      availability: { available: true },
    }],
  };

  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const baseStore = await loadInMemoryKvStore(() => clock);
    const discoveryStore = createCountingStore(baseStore);
    const mcpStore = createCountingStore(baseStore);
    const env = {
      SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1',
      SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1',
      SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED,
      SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '2',
      SHOPIFY_CATALOG_BREAKER_OPEN_MS: '15000',
    };

    const discoveryBudget = createShopifyCatalogSharedBudget({ env, store: discoveryStore, now: () => clock });
    const mcpBudget = createShopifyCatalogSharedBudget({ env, store: mcpStore, now: () => clock });

    let discoveryMode = '200';
    const discovery = mountFixture({
      env,
      sharedBudget: discoveryBudget,
      answer: () => {
        if (discoveryMode === '429') return new Response('limited', { status: 429, headers: { 'Retry-After': '5' } });
        return ok();
      },
    });

    const infoLogs = [];
    let mcpSearchCalls = 0;
    let mcpBehavior = async () => [mcpCatalogProduct];
    serveMod.resetServeAgentIdsForTest();
    const serve = serveMod.createGlobalCatalogServe({
      env,
      now: () => clock,
      log: { info: (fields) => infoLogs.push(fields), warn: () => {} },
      sharedBudget: mcpBudget,
      search: (args) => { mcpSearchCalls += 1; return mcpBehavior(args); },
    });
    const view = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );

    // 1. Cross-door atomic RPS cap of 2: discovery consumes slot 1, MCP consumes slot 2, third call is shed cleanly.
    assert.equal((await discovery.post()).status, 200);
    const mcpOut1 = await view.callTool('search_catalog', { query: 'sunscreen', market: 'US' });
    assert.equal(mcpOut1.products, OWN_ANSWER.products);
    assert.equal(mcpOut1.shopify_catalog_results.length, 1);
    assert.equal(mcpSearchCalls, 1);

    const mcpShed = await view.callTool('search_catalog', { query: 'sunscreen', market: 'US' });
    assert.equal(mcpShed, OWN_ANSWER, 'inner search_catalog answer must be returned untouched when shed');
    assert.equal(mcpSearchCalls, 1, 'Shopify must not be called past shared rpsLimit');
    assert.equal(infoLogs.at(-1).reason, 'rate_limited');
    assert.deepEqual(discoveryStore.calls[0], { key: SHARED_RPS_KEY, limit: 2, opts: { ttlMs: 1000 } });
    assert.deepEqual(mcpStore.calls[0], { key: SHARED_RPS_KEY, limit: 2, opts: { ttlMs: 1000 } });

    // 2. Shared single budget object: 429 on globalCatalogServeDoor opens the breaker for shoppingAgentDiscovery too (clamped retryAfterMs),
    // and 429 on shoppingAgentDiscovery opens the breaker for globalCatalogServeDoor.
    clock += 1001;
    const sharedOne = createShopifyCatalogSharedBudget({ env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' }, store: baseStore, now: () => clock });
    const discoveryShared = mountFixture({
      env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      sharedBudget: sharedOne,
      answer: () => (discoveryMode === '429'
        ? new Response('limited', { status: 429, headers: { 'Retry-After': '5' } })
        : ok()),
    });
    const sharedLogs = [];
    let sharedMcpCalls = 0;
    const sharedServe = serveMod.createGlobalCatalogServe({
      env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      now: () => clock,
      log: { info: (fields) => sharedLogs.push(fields), warn: () => {} },
      sharedBudget: sharedOne,
      search: async () => {
        sharedMcpCalls += 1;
        const err = new HostCommerceError('SHOPIFY_CATALOG_RATE_LIMITED', 'limited');
        err.retryAfterMs = 5000;
        throw err;
      },
    });
    const sharedView = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: sharedServe, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );

    assert.equal(await sharedView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(sharedMcpCalls, 1);
    assert.equal(sharedLogs.at(-1).reason, 'rate_limited');
    assert.equal(sharedOne.isOpen(), true);
    assert.equal(sharedOne.getState().openUntilMs, clock + 5000);

    // Discovery is immediately shed while the shared breaker is open, and MCP logs breaker_open.
    const discoveryCallsBefore = discoveryShared.calls.length;
    assert.equal((await discoveryShared.post()).status, 429);
    assert.equal(discoveryShared.calls.length, discoveryCallsBefore);
    assert.equal(await sharedView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(sharedMcpCalls, 1);
    assert.equal(sharedLogs.at(-1).reason, 'breaker_open');

    // Reverse direction: 429 on discovery opens the shared breaker and causes MCP to skip with breaker_open.
    clock += 5001;
    discoveryMode = '429';
    assert.equal((await discoveryShared.post()).status, 429);
    assert.equal(sharedOne.isOpen(), true);
    assert.equal(sharedOne.getState().openUntilMs, clock + 5000);
    assert.equal(await sharedView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(sharedMcpCalls, 1);
    assert.equal(sharedLogs.at(-1).reason, 'breaker_open');
    discoveryMode = '200';

    // 3. Three consecutive non-429 upstream failures open the 15s soft breaker across both doors.
    clock += 5001;
    let failCalls = 0;
    const triServe = serveMod.createGlobalCatalogServe({
      env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      now: () => clock,
      log: { info: (fields) => sharedLogs.push(fields), warn: () => {} },
      sharedBudget: sharedOne,
      search: async () => {
        failCalls += 1;
        throw new HostCommerceError('SHOPIFY_CATALOG_UNAVAILABLE', 'down');
      },
    });
    const triView = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: triServe, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await triView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    }
    assert.equal(failCalls, 3);
    assert.equal(sharedOne.isOpen(), true);
    assert.equal(sharedOne.getState().openUntilMs, clock + 15_000);
    const discoveryCallsAfter3 = discoveryShared.calls.length;
    assert.equal((await discoveryShared.post()).status, 429);
    assert.equal(discoveryShared.calls.length, discoveryCallsAfter3);
    assert.equal(await triView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(failCalls, 3);
    assert.equal(sharedLogs.at(-1).reason, 'breaker_open');

    // 4. Local inFlight cap still holds when shared budget is enabled, and plain HTTP 429 errors open the breaker with retryAfterMs.
    clock += 15_001;
    const capBudget = createShopifyCatalogSharedBudget({ env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' }, store: baseStore, now: () => clock });
    const capLogs = [];
    let releaseHeld;
    const heldPromise = new Promise((resolve) => { releaseHeld = resolve; });
    const capServe = serveMod.createGlobalCatalogServe({
      env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      now: () => clock,
      maxInFlight: 1,
      log: { info: (fields) => capLogs.push(fields), warn: () => {} },
      sharedBudget: capBudget,
      search: async () => { await heldPromise; return [mcpCatalogProduct]; },
    });
    const capView = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: capServe, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );
    const firstHeld = capView.callTool('search_catalog', { query: 'sunscreen', market: 'US' });
    const secondCapped = await capView.callTool('search_catalog', { query: 'sunscreen', market: 'US' });
    assert.equal(secondCapped, OWN_ANSWER);
    assert.equal(capLogs.at(-1).reason, 'in_flight_cap');
    releaseHeld();
    assert.equal((await firstHeld).shopify_catalog_results.length, 1);

    const status429Logs = [];
    const status429Serve = serveMod.createGlobalCatalogServe({
      env: { ...env, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      now: () => clock,
      log: { info: (fields) => status429Logs.push(fields), warn: () => {} },
      sharedBudget: capBudget,
      search: async () => {
        const err = new Error('too many requests');
        err.status = 429;
        err.retryAfterMs = 7000;
        throw err;
      },
    });
    const status429View = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: status429Serve, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );
    assert.equal(await status429View.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(status429Logs.at(-1).reason, 'rate_limited');
    assert.equal(capBudget.getState().openUntilMs, clock + 7000);

    // 5. Missing DB (sharedBudget with getDb() === null, or omitted sharedBudget) skips only the supplemental call and never fails search_catalog or trips the breaker.
    const noDbLogs = [];
    let noDbSearchCalls = 0;
    const noDbBudget = createShopifyCatalogSharedBudget({ getDb: () => null, now: () => clock });
    const noDbServe = serveMod.createGlobalCatalogServe({
      env: {
        SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1',
        SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED,
      },
      now: () => clock,
      log: { info: (fields) => noDbLogs.push(fields), warn: () => {} },
      sharedBudget: noDbBudget,
      search: async () => { noDbSearchCalls += 1; return [mcpCatalogProduct]; },
    });
    const noDbView = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: noDbServe, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );
    assert.equal(await noDbView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(noDbSearchCalls, 0);
    assert.equal(noDbLogs.at(-1).reason, 'quota_unavailable');
    assert.equal(noDbBudget.isOpen(), false);

    // 6. globalCatalogServeSurface forwards sharedBudget option (including lazy getter, matching src/server.js) to defaultGlobalCatalogServe when serve is omitted.
    const prevFlag = process.env.SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED;
    const prevAgents = process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
    serveMod.resetDefaultGlobalCatalogServe();
    try {
      process.env.SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED = '1';
      process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = LISTED;
      const surfaceLogs = [];
      let surfaceCalls = 0;
      const forwardedView = serveMod.globalCatalogServeSurface(
        { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
        {
          dialect: 'mcp',
          log: { info: (fields) => surfaceLogs.push(fields), warn: () => {} },
          sharedBudget: () => noDbBudget,
          search: async () => { surfaceCalls += 1; return [mcpCatalogProduct]; },
          invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }),
        },
      );
      assert.equal(await forwardedView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
      assert.equal(surfaceCalls, 0);
      assert.equal(surfaceLogs.at(-1).reason, 'quota_unavailable');
    } finally {
      serveMod.resetDefaultGlobalCatalogServe();
      if (prevFlag === undefined) delete process.env.SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED;
      else process.env.SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED = prevFlag;
      if (prevAgents === undefined) delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
      else process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = prevAgents;
    }

    // 7. Default-off switch preserves legacy per-process 60s breaker and ignores injected sharedBudget.
    const legacyLogs = [];
    const unusedBudget = createShopifyCatalogSharedBudget({
      env: { SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10' },
      store: {
        async incrementCounterBelow() {
          throw new Error('shared budget must not be called when flag is off');
        },
      },
      now: () => clock,
    });
    let legacyCalls = 0;
    const legacyServe = serveMod.createGlobalCatalogServe({
      env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED },
      now: () => clock,
      log: { info: (fields) => legacyLogs.push(fields), warn: () => {} },
      sharedBudget: unusedBudget,
      search: async () => {
        legacyCalls += 1;
        throw new HostCommerceError('SHOPIFY_CATALOG_RATE_LIMITED', 'limited');
      },
    });
    const legacyView = serveMod.globalCatalogServeSurface(
      { tools: [{ name: 'search_catalog' }], callTool: async () => OWN_ANSWER },
      { dialect: 'mcp', serve: legacyServe, invokeContext: () => ({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: false }) },
    );
    assert.equal(await legacyView.callTool('search_catalog', { query: 'sunscreen', market: 'US' }), OWN_ANSWER);
    assert.equal(legacyCalls, 1);
    assert.equal(legacyServe.stateForTest().openUntilMs, clock + 60_000);
    assert.equal(unusedBudget.isOpen(), false);
    assert.equal(legacyLogs.at(-1).reason, 'rate_limited');
  } finally {
    Date.now = realNow;
  }
});

test('dead file replyComposer.js and retired pre-split root Python cluster remain removed', () => {
  const retiredFiles = [
    'src/findProductsMulti/replyComposer.js',
    'routes/agent_shop_gateway.py',
    'services/product_query_service.py',
    'services/similarity_service.py',
    'services/similarity_config.py',
    'tests/test_agent_shop_gateway_beauty_proxy.py',
    'tests/test_similar_handler.py',
    'tests/test_similarity_config.py',
    'tests/test_similarity_service.py',
  ];
  for (const relPath of retiredFiles) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, relPath)),
      false,
      `${relPath} must remain removed`,
    );
  }
});

function latch() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}

test('shared reservations never authorize a stale query, route, grant, deadline or breaker', async t => {
  const door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const id = 'agent_0123456789abcdef';
  const malay = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_MALAY_AGENT_ID';
  const sg = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID';
  for (const [mode, change, expected] of [
    ['US', 'unchanged', 'ok'], ['Malay', 'unchanged', 'ok'], ['SG', 'unchanged', 'ok'],
    ['US', 'withhold', 'query_withheld'], ['US', 'tester off', 'query_withheld'],
    ['US', 'subject revoked', 'query_withheld'], ['US', 'budget off', 'query_withheld'],
    ['US', 'breaker opened', 'breaker_open'], ['US', 'deadline elapsed', 'timeout'],
    ['Malay', 'grant expired', 'query_withheld'], ['Malay', 'route off', 'query_withheld'],
    ['SG', 'route off', 'query_withheld'], ['SG', 'withhold', 'query_withheld'],
  ]) {
    await t.test(mode + ': ' + change, async () => {
      let active = true, hosted = true, withheld = false, clock = 1000;
      const env = {
        [door.HOSTED_AGENTS_FLAG]: id, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', [door.SHARED_BUDGET_FLAG]: '1',
        ...(mode === 'SG' ? { [sg]: id } : mode === 'Malay' ? { [malay]: id } : {}),
      };
      const calls = [], counter = latch(), reserving = latch();
      const budget = createShopifyCatalogSharedBudget({
        env, now: () => clock,
        store: { incrementCounterBelow() { reserving.release(); return counter.wait; } },
      });
      const serve = door.createGlobalCatalogServe({
        env, sharedBudget: budget, now: () => clock, deadlineMs: 1000,
        queryWithheld: () => withheld, shadowOff: () => true,
        search(args) { calls.push(args.query); return []; },
      });
      const p = serve.plan({
        toolName: 'search_catalog', dialect: 'mcp', sgAlternatives: mode === 'SG',
        toolArgs: { query: mode === 'Malay' ? 'beg galas kalis air' : 'garden tray', market: mode === 'US' ? 'US' : 'SG' },
        agentId: () => id, hostedAgentId: () => hosted ? id : null, activeCatalogTesterId: () => active ? id : null,
      });
      assert.ok(p);
      if (mode === 'Malay') assert.ok(p.malay);
      const pending = serve.start(p);
      await reserving.wait;
      assert.equal(calls.length, 0);
      if (change === 'withhold') withheld = true;
      if (change === 'tester off') env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '0';
      if (change === 'subject revoked') hosted = false;
      if (change === 'grant expired') active = false;
      if (change === 'budget off') delete env[door.SHARED_BUDGET_FLAG];
      if (change === 'route off') delete env[mode === 'SG' ? sg : malay];
      if (change === 'breaker opened') budget.recordFailure({ status: 429, retryAfterMs: 5000 });
      if (change === 'deadline elapsed') clock += 1000;
      counter.release(1);
      assert.equal((await pending).reason, expected);
      assert.deepEqual(calls, expected === 'ok' ? [mode === 'Malay' ? 'waterproof backpack' : 'garden tray'] : []);
      assert.equal(serve.stateForTest().inFlight, 0);
      assert.equal(budget.getState().consecutiveFailures, 0);
    });
  }
});

test('overlapping catalog replies cannot erase a newer shared Retry-After', async t => {
  const door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const id = 'agent_0123456789abcdef';
  const env = {
    [door.SHARED_BUDGET_FLAG]: '1', SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1',
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: id, SHOPIFY_CATALOG_SHARED_RPS_LIMIT: '10',
  };
  for (const first of ['MCP', 'discovery']) {
    await t.test(first + ' answers last', async () => {
      let clock = 1000;
      const now = () => clock;
      const budget = createShopifyCatalogSharedBudget({ env, now, store: await loadInMemoryKvStore(now) });
      const sent = latch(), release = latch();
      const slow = async value => { sent.release(); await release.wait; return value; };
      let calls = 0;
      const serve = door.createGlobalCatalogServe({ env, now, sharedBudget: budget, search() {
        if (++calls === 1 && first === 'MCP') return slow([]);
        throw Object.assign(new Error('limited'), { status: 429, retryAfterMs: 5000 });
      } });
      const ask = () => serve.start(serve.plan({
        dialect: 'mcp', toolName: 'search_catalog', toolArgs: payload, agentId: () => id,
      }));
      const pending = first === 'MCP' ? ask()
        : mountFixture({ env, sharedBudget: budget, answer: () => slow(ok()) }).post();
      await sent.wait;
      assert.equal((await ask()).reason, 'rate_limited');
      const opensUntil = clock + 5000;
      assert.equal(budget.getState().openUntilMs, opensUntil);
      release.release();
      if (first === 'MCP') assert.equal((await pending).reason, 'ok');
      else assert.equal((await pending).status, 200);
      clock = opensUntil - 1;
      assert.equal((await ask()).reason, 'breaker_open');
      assert.equal(budget.getState().openUntilMs, opensUntil);
      clock++;
      assert.equal(budget.isOpen(), false);
    });
  }
});

test('discovery rechecks the shared breaker after its reservation resolves', async () => {
  const env = { SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1' };
  const counter = latch(), reserving = latch();
  const budget = createShopifyCatalogSharedBudget({
    env, store: { incrementCounterBelow() { reserving.release(); return counter.wait; } },
  });
  const view = mountFixture({ env, sharedBudget: budget });
  const pending = view.post();
  await reserving.wait;
  budget.recordFailure({ status: 429, retryAfterMs: 5000 });
  counter.release(1);
  assert.equal((await pending).status, 429);
  assert.equal(view.calls.length, 0);
  assert.ok(budget.isOpen());
});

test('a late provider response cannot supply shared results after the deadline or a withdrawal', async t => {
  const door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const id = 'agent_0123456789abcdef';
  for (const change of ['deadline', 'withdrawn']) {
    await t.test(change, async () => {
      let clock = 1000;
      const env = { [door.SHARED_BUDGET_FLAG]: '1', SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: id };
      const now = () => clock;
      const budget = createShopifyCatalogSharedBudget({ env, now, store: await loadInMemoryKvStore(now) });
      const sent = latch(), response = latch();
      const serve = door.createGlobalCatalogServe({
        env, sharedBudget: budget, now, deadlineMs: 1000,
        search() { sent.release(); return response.wait; },
      });
      const pending = serve.start(serve.plan({
        toolName: 'search_catalog', toolArgs: payload, dialect: 'mcp', agentId: () => id,
      }));
      await sent.wait;
      if (change === 'deadline') clock += 1001;
      else delete env[door.SHARED_BUDGET_FLAG];
      response.release([product]);
      const result = await pending;
      assert.equal(result.reason, change === 'deadline' ? 'timeout' : 'query_withheld');
      assert.equal(result.products, undefined);
    });
  }
});

test('shared discovery withholds on withdrawal during reservation or before delivery', async t => {
  for (const phase of ['reservation', 'delivery']) {
    await t.test(phase, async () => {
      let withdrawn = false;
      const pause = latch(), reached = latch();
      const wait = async () => { reached.release(); await pause.wait; };
      const view = mountFixture({
        env: { SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED: '1' },
        queryWithheld: () => withdrawn,
        reserve: async () => { if (phase === 'reservation') await wait(); return true; },
        answer: async () => { if (phase === 'delivery') await wait(); return ok(); },
      });
      const pending = view.post();
      await reached.wait;
      withdrawn = true;
      pause.release();
      assert.equal((await pending).status, 429);
      if (phase === 'reservation') assert.equal(view.calls.length, 0);
    });
  }
});
