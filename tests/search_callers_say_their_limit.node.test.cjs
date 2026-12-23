'use strict';

// Callers that search through this gateway's own door and wait only a short time say how long they wait, so that the door can keep to it
// (X-Internal-Search-Timeout-Ms; SEARCH_NAMED_KIND). The real callers over a stubbed axios.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.AURORA_BFF_USE_MOCK = 'true';
process.env.PIVOTA_BACKEND_BASE_URL = 'https://search.test';
process.env.PIVOTA_BACKEND_AGENT_API_KEY = 'test_key';

const axios = require('axios');
const LIMIT = 'X-Internal-Search-Timeout-Ms';

async function sentBy(call) {
  const sent = [];
  const realGet = axios.get;
  axios.get = async (url, config) => { sent.push({ url, ...config }); return { status: 200, data: { products: [] } }; };
  try { await call(); } finally { axios.get = realGet; }
  return sent;
}
function saysItsLimit(sent) {
  assert.ok(sent.length >= 1, 'the search ran');
  for (const { url, timeout, headers } of sent) {
    assert.match(url, /\/agent\/(v1\/(beauty\/)?products\/search|shop\/v1\/invoke)$/);
    assert.ok(timeout > 0);
    assert.equal(headers[LIMIT], String(timeout));
  }
}

test('the chat\'s catalog search', async () => {
  const { __internal } = require('../src/auroraBff/routes');
  const search = (extra) => sentBy(() => __internal.searchPivotaBackendProducts({ query: 'hand cream', limit: 4, logger: null, ...extra }));
  const plain = await search({ timeoutMs: 1800 });
  saysItsLimit(plain);
  // What is left of the chat's time, not the setting.
  const late = await search({ timeoutMs: 1800, deadlineMs: Date.now() + 900 });
  saysItsLimit(late);
  assert.ok(late[0].timeout <= 900 && plain[0].timeout > 900, `${late[0].timeout} ${plain[0].timeout}`);
});

test('the chat\'s product lookup for a suggested product', async () => {
  const { __internal } = require('../src/auroraBff/usecases/recoHybridResolveCandidates');
  saysItsLimit(await sentBy(() => __internal.defaultSearchProducts({ query: 'hand cream' })));
});

test('the product resolver', async () => {
  const { _internals } = require('../src/services/productGroundingResolver');
  saysItsLimit(await sentBy(() => _internals.fetchCandidatesViaAgentSearch({ pivotaApiBase: 'https://search.test', pivotaApiKey: 'k', query: 'hand cream', timeoutMs: 700 })));
});

test('the search fallback, over both doors', async () => {
  const { createCommerceResolutionRuntime } = require('../src/modules/execution/commerce_resolution');
  const sent = [];
  const runtime = createCommerceResolutionRuntime({
    httpRequest: async (config) => { sent.push(config); return { status: 200, data: { products: [], metadata: {} } }; },
    normalizeAgentProductsListResponse: (body) => body,
  });
  for (const useSearchEndpoint of [true, false]) {
    await runtime.invokeFindProductsMultiFallbackOnce({ url: 'https://search.test/agent/shop/v1/invoke', searchUrl: 'https://search.test/agent/v1/products/search',
      payload: { search: { query: 'hand cream' } }, requestSource: 'aurora-bff', useSearchEndpoint, timeoutMs: 650 });
  }
  assert.deepEqual(sent.map(({ method, timeout }) => [method, timeout]), [['GET', 650], ['POST', 650]]);
  saysItsLimit(sent);
});
