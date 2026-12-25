'use strict';

// A search that says what is wanted and finds nothing says so. It does not ask what to prioritize.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://plain-empty.example';
const { server, port } = holdLoopbackPort();

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
for (const name of ['SEARCH_PLAIN_EMPTY_PAGE', 'MCP_GENERAL_CATALOG_SEARCH_ENABLED', 'COMMERCE_READ_CACHE_ENABLED', 'PUBLIC_READ_MCP_ENABLED', 'DATABASE_URL']) delete process.env[name];
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);

const { FLAG, NO_MATCH, NO_MATCH_ZH, plainMiss } = require('../src/services/plainEmptyPage');
const { namesSomething } = require('../src/services/requestedProduct');
const { eligibleCatalogResponse } = require('../src/services/catalogDiscovery');
server.on('request', require('../src/server'));
test.afterEach(() => { nock.cleanAll(); delete process.env[FLAG]; });
test.after(() => { nock.enableNetConnect(); server.close(); server.closeAllConnections(); });

const on = (run) => { process.env[FLAG] = '1'; try { return run(); } finally { delete process.env[FLAG]; } };
const asks = (extra = {}) => ({
  status: 'success', success: true, products: [], total: 0, reply: 'What should we prioritize?\n1) Brand lookup',
  reason_codes: ['NEEDS_CLARIFICATION', 'FILTERED_TO_EMPTY', 'AMBIGUITY_CLARIFY'], follow_up_questions: ['Which brand?'],
  intent: { language: 'en', ambiguity: { needs_clarification: true, missing_slots: [], clarifying_questions: ['A coat?'] } },
  clarification: { question: 'What should we prioritize?', options: ['Brand lookup'] },
  metadata: { query_source: 'agent_products_search', search_decision: { final_decision: 'clarify', clarify_triggered: true, query_class: 'exploratory' } }, ...extra,
});

test('which searches say what is wanted', () => {
  for (const query of ['tweezers', 'recommend a moisturizer', 'setting spray for long days', 'stainless steel water bottle', 'large pores', 'something for dry skin', 'anything vegan',
    'things for my dog', 'gift set', 'spa gift basket for her', 'christmas tree', '推荐防晒', '我想买口红', '日焼け止め', 'crème solaire']) assert.equal(namesSomething(query), true, query);
  for (const query of ['surprise me', 'recommend something', 'any suggestions', 'gift for mom', 'a gift for my mom under $50', 'birthday gift ideas for dad', 'what should I buy', 'something nice', 'best sellers',
    'new arrivals', 'under $20', 'black', '随便推荐点商品', '送妈妈的礼物', '有什么好物', '', null, undefined, 7]) assert.equal(namesSomething(query), false, String(query));
});

test('switched off, and on any page with products, the answer is the same object', () => {
  const body = asks();
  assert.equal(plainMiss(body, 'tweezers'), body);
  for (const value of ['0', 'true', 'on', '']) { process.env[FLAG] = value; assert.equal(plainMiss(body, 'tweezers'), body, value); }
  on(() => {
    for (const same of [asks({ products: [{ id: 1 }] }), asks({ results: [{ id: 1 }] }), asks({ products: undefined }), null, 'text', [1]]) assert.equal(plainMiss(same, 'tweezers'), same);
    assert.equal(plainMiss(body, 'surprise me'), body, 'a request that names nothing keeps its question');
  });
});

test('the question goes, and everything else stays', () => {
  const body = asks();
  const before = structuredClone(body);
  const out = on(() => plainMiss(body, 'tweezers for eyebrows'));
  assert.deepEqual(body, before, 'the answer it was given is not written to');
  const { clarification, follow_up_questions: questions, ...rest } = before;
  assert.deepEqual(out, { ...rest, reply: NO_MATCH, reason_codes: ['FILTERED_TO_EMPTY'],
    intent: { language: 'en', ambiguity: { needs_clarification: false, missing_slots: [], clarifying_questions: [] } },
    metadata: { query_source: 'agent_products_search', search_decision: { final_decision: 'no_match', clarify_triggered: false, query_class: 'exploratory' } } });
  assert.equal(on(() => plainMiss(asks(), '推荐防晒')).reply, NO_MATCH_ZH);
  assert.equal(on(() => plainMiss(asks(), '日焼け止め乳液')).reply, NO_MATCH);
});

test('the other canned sentences go too, with or without a question', () => {
  for (const reply of ['Please search for a product, brand, category, or skin concern.', 'I couldn’t find solid matches for adult cold-weather outerwear.']) {
    const out = on(() => plainMiss({ status: 'success', success: true, products: [], reply, metadata: {} }, 'green color corrector'));
    assert.equal(out.reply, NO_MATCH);
    assert.equal(out.metadata.search_decision.final_decision, 'no_match');
    assert.ok(!('reason_codes' in out) && !('intent' in out));
  }
  const miss = { status: 'failed', success: false, products: [], reply: 'No matching beauty products found on the mainline catalog path.', metadata: { failure_class: 'beauty_mainline_empty' } };
  assert.equal(on(() => plainMiss(miss, 'travel size deodorant')).reply, NO_MATCH);
  const silent = { status: 'success', success: true, products: [], reply: null, metadata: {} };
  assert.equal(on(() => plainMiss(silent, 'tweezers')), silent, 'a page that says nothing needs nothing');
});

test('a search that failed, did not finish or was refused keeps its own words', () => {
  on(() => {
    for (const extra of [{ error: 'UPSTREAM' }, { success: false }, { status: 'failed' }, { status: 'degraded' },
      { metadata: { primary_recall_degraded: true } }, { metadata: { partial: true } }, { metadata: { degraded_reason: 'timeout' } },
      { metadata: { search_decision: { decision_lock_reason: 'buyer_market_has_no_pricing_currency' } } },
      { status: 'failed', success: false, error: 'BEAUTY_PRIMARY_RECALL_FAILED', metadata: { failure_class: 'beauty_mainline_empty' } }]) {
      const body = asks(extra);
      assert.equal(plainMiss(body, 'tweezers'), body, JSON.stringify(extra));
    }
  });
});

test('another source may stand beside a plain miss, and still not beside a refusal', () => {
  const beside = (body) => eligibleCatalogResponse(on(() => plainMiss(body, 'tweezers')));
  const canned = { status: 'success', success: true, products: [], reply: 'Please search for a product, brand, category, or skin concern.', metadata: { search_decision: { final_decision: 'empty' } } };
  assert.equal(eligibleCatalogResponse(canned), true);
  assert.equal(beside(canned), true, 'as before');
  assert.equal(eligibleCatalogResponse(asks()), false, 'a question is an answer of its own');
  assert.equal(beside(asks()), true, 'nothing found is not');
  for (const extra of [{ strict_empty_reason: 'x' }, { search_decision: { decision_locked: true } }]) assert.equal(beside(asks({ metadata: extra })), false, JSON.stringify(extra));
  assert.equal(beside(asks({ safety: { contraindications_blocked: ['x'], rules_applied: [], risk_level: 'info' } })), false);
});

const row = (title, i) => ({ product_id: 'r' + i, merchant_id: 'm1', title, price: 20, currency: 'USD', in_stock: true, image_url: 'https://shop.example/i.jpg',
  product_url: 'https://shop.example/products/r' + i });
async function search(query) {
  const rows = ['Woven Basket', 'Desk Lamp', 'Wool Scarf'].map(row);
  nock(base).post(/\/agent\/v2\/products\/search/).query(true).reply(200, { status: 'success', success: true, products: rows, total: rows.length });
  const { body } = await requestTo(server).post('/mcp').send({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'search_catalog', arguments: { query, market: 'US' } } }).expect(200);
  return body.result.structuredContent || JSON.parse(body.result.content[0].text);
}

test('through the door: a question when off, a plain miss when on, and still a question for a request that names nothing', async () => {
  const off = await search('garden trowel');
  assert.equal(off.products.length, 0);
  assert.ok(off.clarification?.question, 'today the door asks');
  process.env[FLAG] = '1';
  const out = await search('kitchen timer'); // not the same words: the door keeps an answer for a while
  assert.equal(out.products.length, 0);
  assert.equal(out.reply, NO_MATCH);
  assert.ok(!('clarification' in out));
  assert.ok(!JSON.stringify(out).includes('prioritize'), 'no part of the answer asks');
  const vague = await search('surprise me');
  assert.ok(vague.clarification?.question);
});
