'use strict';

// Why a `search_catalog` page on the real /mcp route is empty, answered by the REAL search lane over this process's own
// loopback (nothing mocks the envelope). docs/agent-checkout/safety-kernel-contract.md promises a partner
// `buyer_market_has_no_pricing_currency` for a market Pivota prices nothing in.

const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const { recordLaneAnswers } = require('./_support/laneAnswers.cjs');
const { readSearch } = require('../scripts/agent-readiness-eval/lib/responses.cjs');

const { server, port } = holdLoopbackPort();
// The product search behind the lane: refuses every connection, except while a test has nock answer for it.
const BACKEND = 'http://127.0.0.1:1';
Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', PORT: String(port), AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: BACKEND, PIVOTA_API_KEY: 'fixture',
  // The beauty lane needs a database to be configured. This one refuses every connection: an unpriced market must be
  // answered before any read, and a priced one is then a search that did not complete.
  DATABASE_URL: 'postgres://none:none@127.0.0.1:1/none',
});
for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'SELF_INVOKE_BASE']) delete process.env[name];
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
server.on('request', require('../src/server'));
const lane = recordLaneAnswers(server);
test.after(() => { nock.cleanAll(); nock.enableNetConnect(); server.close(); server.closeAllConnections(); });

const TOKEN = 'buyer_market_has_no_pricing_currency';

async function search(query, market, { local = false } = {}) {
  lane.last = null;
  const { body } = await requestTo(server).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'search_catalog', arguments: { query, market, page_size: 3 } } }).expect(200);
  assert.ok(body.result && body.result.isError !== true, JSON.stringify(body).slice(0, 400));
  if (local) assert.equal(lane.last, null, 'unreadable market stayed outside the lane');
  else assert.ok(lane.last, 'the lane itself answered');
  return JSON.parse(body.result.content[0].text);
}

test('an unpriced or unreadable market is told to the partner in the documented field', async () => {
  for (const [query, market] of [['toner', 'DE'], ['toner', 'ZZ'], ['lipstick', 'SG,USA']]) {
    const local = market.includes(',');
    const answer = await search(query, market, { local });
    if (!local) assert.equal(lane.last.metadata.search_decision.decision_lock_reason, TOKEN, `${market}: the lane's own answer`);
    assert.deepEqual(answer.products, []);
    assert.deepEqual(answer.metadata.search_decision, { decision_lock_reason: TOKEN }, `${query} ${market}`);
    assert.equal(answer.empty_reason, 'filtered_out');
    assert.equal(readSearch({ value: answer }).empty_class, 'filtered_out');
  }
});

test('and also when the beauty contract has written its own name over the reason', async () => {
  const answer = await search('sunscreen spf 50', 'ZZ');
  assert.equal(lane.last.metadata.search_decision.decision_lock_reason, 'pivot_beauty_contract_v1');
  assert.deepEqual(answer.metadata.search_decision, { decision_lock_reason: TOKEN });
  assert.equal(answer.empty_reason, 'filtered_out', 'not a failure to retry');
});

test('a search that broke behind `status: success` is not called an absence, and no lane name is sent', async () => {
  const answer = await search('running shoes', 'US');
  assert.equal(lane.last.status, 'success');
  assert.equal(lane.last.metadata.strict_empty_reason, 'shopping_mainline_exception');
  assert.deepEqual(answer.products, []);
  assert.equal(answer.empty_reason, 'upstream_degraded');
  assert.equal(JSON.stringify(answer).includes('shopping_mainline_exception'), false);
  assert.equal(readSearch({ value: answer }).empty_class, 'upstream_degraded');
});

test('a page that asks the buyer a question carries the question and no reason, unless the search also broke', async (t) => {
  // The backend is still failing here: the lane asks its question and also reports the failure.
  const broken = await search('gift for my mom', 'US');
  assert.ok(broken.clarification.question);
  assert.equal(broken.empty_reason, 'upstream_degraded');

  const empty = { status: 'success', products: [], total: 0 };
  nock(BACKEND).persist().get(/.*/).reply(200, empty).post(/.*/).reply(200, empty);
  t.after(() => nock.cleanAll());
  const answer = await search('gift', 'US');
  assert.equal(lane.last.metadata.search_decision.final_decision, 'clarify');
  assert.deepEqual(answer.products, []);
  assert.ok(answer.clarification.question);
  assert.equal('empty_reason' in answer, false);
  assert.equal(readSearch({ value: answer }).empty_class, 'clarification');

  // The same backend, a search that ran and found nothing: that one is an absence.
  assert.equal((await search('trail running shoes', 'US')).empty_reason, 'no_match');
});

test('a request that names nothing to search for carries the reply and no reason', async () => {
  const answer = await search('hello', 'US');
  assert.equal(lane.last.metadata.query_source, 'search_quality_contract_v1_safe_empty');
  assert.deepEqual(answer.products, []);
  assert.match(answer.reply, /search for a product/);
  assert.equal('empty_reason' in answer, false);
  assert.equal(readSearch({ value: answer }).empty_class, 'reply_only');
});
