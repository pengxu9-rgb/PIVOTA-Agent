'use strict';

// scripts/probe-cafe24-store-ucp.cjs — offline. Every request goes to an injected fake; no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('crypto');

const probe = require('../scripts/probe-cafe24-store-ucp.cjs');

const STORE = 'examplemall';
const PROFILE_HOST = `${STORE}.cafe24.com`;
const API_HOST = `${STORE}.cafe24api.com`;
const ENDPOINT = `https://${API_HOST}/api/ucp/mcp`;
const ENV = { UCP_AGENT_PROFILE_URL: 'https://agent.example.org/.well-known/ucp-agent' };
const SECRET_TITLE = 'UNIQUE-TITLE-MARKER';
const SECRET_URL = 'https://examplemall.cafe24.com/product/unique-url-marker';
const SECRET_AMOUNT = 98765;
const SESSION_ID = 'SESSIONVALUE-MARKER-7f3c';

function sink() {
  let text = '';
  return { write: (s) => { text += s; }, text: () => text };
}

function reportOf(out) {
  const line = out.text().split('\n').find((l) => l.startsWith('CAFE24_STORE_UCP_PROBE {'));
  assert.ok(line, out.text());
  assert.ok(out.text().includes('CAFE24_STORE_UCP_PROBE_DONE'));
  return JSON.parse(line.slice('CAFE24_STORE_UCP_PROBE '.length));
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function profile({ mcp = ENDPOINT, handlers = {} } = {}) {
  return {
    ucp: {
      version: '2026-08-25',
      services: {
        'dev.ucp.shopping': [
          { version: '2026-08-25', transport: 'rest', endpoint: `https://${API_HOST}/api/ucp` },
          { version: '2026-08-25', transport: 'mcp', endpoint: mcp },
          { version: '2026-08-25', transport: 'embedded' },
        ],
      },
      capabilities: {
        'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }],
        'dev.ucp.shopping.cart': [{ version: '2026-08-25' }],
        'dev.ucp.shopping.order': [{ version: '2026-08-25' }],
        'dev.ucp.shopping.catalog.search': [{ version: '2026-08-25' }],
        'dev.ucp.shopping.catalog.lookup': [{ version: '2026-08-25' }],
      },
      payment_handlers: handlers,
    },
    signing_keys: [{ kid: 'k1' }, { kid: 'k2' }],
  };
}

const TOOLS = ['search_catalog', 'lookup_catalog', 'get_product', 'create_checkout', 'complete_checkout'];

function product() {
  return {
    id: '12345',
    title: SECRET_TITLE,
    url: SECRET_URL,
    variants: [{ id: '12345-A', title: SECRET_TITLE, price: { amount: SECRET_AMOUNT, currency: 'KRW' } }],
  };
}

function toolResult(id, payload) {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
}

/**
 * A fake store. `routes` overrides an answer by key: 'profile', 'tools/list', 'search_catalog', 'lookup_catalog'.
 * Records every request it receives (url, method, headers, parsed body).
 */
function fakeStore(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = null; }
    calls.push({ url: String(url), host: u.hostname, method: init.method || 'GET', headers: { ...(init.headers || {}) }, body });
    if (u.hostname === PROFILE_HOST && u.pathname === '/.well-known/ucp') {
      return routes.profile ? routes.profile() : json(200, profile());
    }
    if (u.hostname === API_HOST && body) {
      const key = body.method === 'tools/call' ? body.params.name : body.method;
      if (routes[key]) return routes[key](body, init);
      if (key === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {
          protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'example-mcp', version: '1.0' } } }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': SESSION_ID } });
      }
      if (key === 'notifications/initialized') return new Response(null, { status: 202 });
      if ((init.headers || {})['mcp-session-id'] !== SESSION_ID) return json(400, { error: 'Session ID required' });
      if (key === 'tools/list') return json(200, { jsonrpc: '2.0', id: body.id, result: { tools: TOOLS.map((name) => ({ name })) } });
      if (key === 'search_catalog' || key === 'lookup_catalog') return json(200, toolResult(body.id, { products: [product()] }));
    }
    return json(404, { error: 'not found' });
  };
  return { fetchImpl, calls };
}

function assertNoSecretsIn(text) {
  assert.ok(!text.includes(SECRET_TITLE), 'a product title reached the output');
  assert.ok(!text.includes('unique-url-marker'), 'a product URL reached the output');
  assert.ok(!text.includes(String(SECRET_AMOUNT)), 'a price amount reached the output');
  assert.ok(!text.includes('12345'), 'a product id reached the output');
}

function assertAnonymous(calls) {
  for (const c of calls) {
    const names = Object.keys(c.headers).map((h) => h.toLowerCase());
    for (const banned of ['authorization', 'signature', 'signature-input']) {
      assert.ok(!names.includes(banned), `${banned} header sent to ${c.host}`);
    }
  }
}

test('full read: profile, tools/list, search, lookup; the report holds shapes and counts only', async () => {
  const store = fakeStore();
  const out = sink();
  const code = await probe.main(['--store', STORE, '--query', 'cushion foundation', '--country', 'kr'],
    { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  assert.equal(code, 0, out.text());
  const r = reportOf(out);
  assert.equal(r.verdict, 'RAN');
  assert.equal(r.stopped_at, 'done');
  assert.equal(r.country, 'KR');
  assert.equal(r.steps.profile.reason, 'ok');
  assert.equal(r.steps.profile.mcp_endpoint, 'pinned');
  assert.deepEqual(r.steps.profile.versions, ['2026-08-25']);
  assert.equal(r.steps.profile.version_overlap, false);
  assert.equal(r.steps.profile.payment_handler_count, 0);
  assert.equal(r.steps.profile.signing_key_count, 2);
  assert.equal(r.steps.profile.advertises.checkout, true);
  assert.equal(r.steps.profile.advertises.catalog_search, true);
  assert.deepEqual(r.steps.profile.services.map((s) => s.transport), ['rest', 'mcp', 'embedded']);
  assert.deepEqual(r.steps.profile.services.map((s) => s.endpoint_on_api_host), [true, true, null]);
  assert.equal(r.steps.tools_list.reason, 'ok');
  assert.deepEqual(r.steps.tools_list.tools, TOOLS);
  assert.equal(r.steps.search.reason, 'ok');
  assert.equal(r.steps.search.products, 1);
  assert.equal(r.steps.search.first_product_id_shape, 'numeric');
  assert.equal(r.steps.search.first_variant_id_shape, 'other');
  assert.deepEqual(r.steps.search.currencies, ['KRW']);
  assert.equal(r.steps.search.priced, true);
  assert.equal(r.steps.lookup.reason, 'ok');
  assert.equal(r.tier.tier, 'anonymous');
  assert.equal(r.tier.signs_requests, false);
  // Exactly the four allowed requests, in order, and nothing else.
  assert.deepEqual(store.calls.map((c) => [c.method, c.host, c.body ? c.body.method : null, c.body && c.body.params ? (c.body.params.name ?? null) : null]),
    [['GET', PROFILE_HOST, null, null], ['POST', API_HOST, 'initialize', null], ['POST', API_HOST, 'notifications/initialized', null],
      ['POST', API_HOST, 'tools/list', null],
      ['POST', API_HOST, 'tools/call', 'search_catalog'], ['POST', API_HOST, 'tools/call', 'lookup_catalog']]);
  assert.deepEqual(r.trace.map((t) => t.status), [200, 200, 202, 200, 200, 200]);
  // The session: opened once, echoed on every later API call (never on the handshake or the profile host).
  assert.deepEqual(r.steps.initialize, { reason: 'ok', http_status: 200, protocol_version: '2025-06-18',
    server_name: 'example-mcp', server_capabilities: ['tools'], session: 'issued' });
  assert.deepEqual(r.steps.initialized, { http_status: 202 });
  assert.equal(store.calls[1].body.params.protocolVersion, '2025-06-18');
  for (const c of store.calls.slice(0, 2)) assert.equal(c.headers['mcp-session-id'], undefined);
  assert.equal(store.calls[2].headers['mcp-session-id'], SESSION_ID);
  for (const c of store.calls.slice(3)) {
    assert.equal(c.headers['mcp-session-id'], SESSION_ID);
    assert.equal(c.headers['mcp-protocol-version'], '2025-06-18');
  }
  assert.deepEqual(r.trace.map((t) => Boolean(t.session_sent)), [false, false, true, true, true, true]);
  assert.ok(!out.text().includes(SESSION_ID), 'the session id reached the output');
  // The search asked for one result in the buyer's market; the lookup asked for the id the search returned.
  assert.deepEqual(store.calls[4].body.params.arguments.catalog,
    { query: 'cushion foundation', context: { address_country: 'KR' }, pagination: { limit: 1 } });
  assert.deepEqual(store.calls[5].body.params.arguments.catalog.ids, ['12345']);
  // Our agent profile rides on every MCP request.
  for (const c of store.calls.slice(3)) assert.equal(c.body.params.arguments.meta['ucp-agent'].profile, ENV.UCP_AGENT_PROFILE_URL);
  // The unsigned UCP agent header rides on tools/list and tools/call only: never the profile host or the handshake.
  assert.equal(r.ucp_agent_header, 'sent');
  for (const c of store.calls.slice(0, 3)) assert.equal(c.headers['ucp-agent'], undefined);
  for (const c of store.calls.slice(3)) assert.equal(c.headers['ucp-agent'], `profile="${ENV.UCP_AGENT_PROFILE_URL}"`);
  assert.deepEqual(r.trace.map((t) => Boolean(t.ucp_agent_sent)), [false, false, false, true, true, true]);
  assertNoSecretsIn(out.text());
  assertAnonymous(store.calls);
});

test('no --query: stops after tools/list, four requests', async () => {
  const store = fakeStore();
  const out = sink();
  const code = await probe.main(['--store', `${STORE}.cafe24.com`], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  assert.equal(code, 0);
  const r = reportOf(out);
  assert.equal(r.stopped_at, 'no_query');
  assert.equal(store.calls.length, 4);
  assert.equal(r.steps.search, undefined);
});

test('an MCP endpoint off the store API host is never contacted', async () => {
  for (const mcp of ['https://elsewhere.example.com/api/ucp/mcp', `https://${API_HOST}/other/mcp`, `https://${STORE}2.cafe24api.com/api/ucp/mcp`]) {
    const store = fakeStore({ profile: () => json(200, profile({ mcp })) });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'profile', mcp);
    assert.equal(r.steps.profile.mcp_endpoint, 'not_pinned');
    assert.equal(store.calls.length, 1, mcp);
  }
});

test('profile 404 or redirect: stops at profile, one request', async () => {
  for (const status of [404, 301]) {
    const store = fakeStore({ profile: () => new Response('', { status, headers: { location: 'https://elsewhere.example.com/' } }) });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'profile');
    assert.equal(r.steps.profile.reason, 'discovery_failed');
    assert.equal(r.steps.profile.http_status, status);
    assert.equal(store.calls.length, 1);
  }
});

test('tools/list refusals are classified, and the probe stops there', async () => {
  const cases = [
    [() => new Response('Bad Request: No valid session ID provided', { status: 400 }), 'mcp_session_required'],
    [(b) => json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32001, message: 'profile_unreachable' } }), 'profile_refused'],
    [() => json(403, {}), 'http_403'],
    [() => json(400, {}), 'http_4xx'],
  ];
  for (const [answer, reason] of cases) {
    const store = fakeStore({ 'tools/list': answer });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.steps.tools_list.reason, reason);
    assert.equal(r.stopped_at, 'tools_list');
    assert.equal(store.calls.length, 4);
  }
});

test('a refused tools/list reports its shape: kind, length, keys, codes, fixed mentions; never its text', async () => {
  const MARK = 'ERRTEXT-MARKER';
  const cases = [
    {
      answer: () => json(400, { error: { code: 'version_unsupported', message: `${MARK} UCP version not supported https://x.example.net/a` } }),
      check: (t) => {
        // A 4xx whose body has an `error` object is classified mcp_error, so R1's plain http_4xx had none.
        assert.equal(t.reason, 'mcp_error');
        assert.equal(t.error_shape.body_kind, 'json');
        assert.deepEqual(t.error_shape.keys, ['error']);
        assert.deepEqual(t.error_shape.error_keys, ['code', 'message']);
        assert.deepEqual(t.error_shape.codes, ['version_unsupported']);
        // From the message text only: 'unsupported' is in the CODE, so it is not a mention.
        assert.equal(t.error_shape.mentions, undefined);
        assert.ok(t.error_shape.message_mentions.includes('version'));
        assert.ok(t.error_shape.message_mentions.includes('not supported'));
        assert.ok(!t.error_shape.message_mentions.includes('unsupported'));
        assert.ok(!t.error_shape.message_mentions.includes('session'));
      },
      ct: 'json',
    },
    {
      answer: () => json(400, { ucp: { version: '2026-08-25' }, messages: [{ type: 'error', code: 'invalid_request', content: MARK }, { type: 'error', code: 'https://x.example.net/c' }] }),
      check: (t) => {
        assert.deepEqual(t.error_shape.keys, ['ucp', 'messages']);
        assert.deepEqual(t.error_shape.codes, ['error', 'invalid_request', 'error']);
      },
      ct: 'json',
    },
    {
      answer: () => new Response(`Bad Request: ${MARK} No valid session ID provided`, { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8', 'mcp-protocol-version': '2025-06-18' } }),
      check: (t) => {
        assert.equal(t.reason, 'mcp_session_required');
        assert.equal(t.error_shape.body_kind, 'text');
        assert.ok(t.error_shape.mentions.includes('session'));
        assert.ok(t.error_shape.mentions.includes('bad request'));
        assert.equal(t.error_shape.keys, undefined);
      },
      ct: 'text',
      headers: ['mcp-protocol-version'],
    },
    {
      answer: () => new Response(`<!DOCTYPE html><html>${MARK}</html>`, { status: 400, headers: { 'content-type': 'text/html' } }),
      check: (t) => { assert.equal(t.error_shape.body_kind, 'html'); assert.deepEqual(t.error_shape.mentions, []); },
      ct: 'html',
    },
    {
      answer: () => new Response(null, { status: 400, headers: { 'www-authenticate': 'Bearer realm="x"' } }),
      check: (t) => { assert.equal(t.error_shape.body_kind, 'empty'); assert.equal(t.error_shape.body_length, 0); },
      ct: 'none',
      headers: ['www-authenticate'],
    },
  ];
  for (const { answer, check, ct, headers = [] } of cases) {
    const store = fakeStore({ 'tools/list': answer });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'tools_list');
    assert.equal(store.calls.length, 4);
    check(r.steps.tools_list);
    assert.equal(r.trace[3].content_type, ct);
    assert.deepEqual(r.trace[3].signal_headers, headers);
    assert.ok(!out.text().includes(MARK), 'refusal text reached the output');
    assert.ok(!out.text().includes('example.net'), 'a URL from the refusal reached the output');
    assert.ok(!out.text().includes('realm'), 'a header value reached the output');
  }
});

test('an ok tools/list carries no error shape; traced answers carry a content-type class', async () => {
  const store = fakeStore();
  const out = sink();
  await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.tools_list.reason, 'ok');
  assert.equal(r.steps.tools_list.error_shape, undefined);
  assert.deepEqual(r.trace.map((t) => t.content_type), ['json', 'json', 'none', 'json']);
  assert.deepEqual(r.trace.map((t) => t.signal_headers), [[], ['mcp-session-id'], [], []]);
});

test('content-type classes and error shapes of odd bodies', () => {
  assert.equal(probe.contentTypeClass('application/json; charset=utf-8'), 'json');
  assert.equal(probe.contentTypeClass('application/problem+json'), 'json');
  assert.equal(probe.contentTypeClass('text/event-stream'), 'event-stream');
  assert.equal(probe.contentTypeClass('image/png'), 'other');
  assert.equal(probe.contentTypeClass(undefined), 'none');
  assert.deepEqual(probe.errorShape(null), { body_kind: 'empty', body_length: 0, mentions: [] });
  const sse = probe.errorShape({ status: 400, response: { raw: 'event: message\ndata: {"error":"x"}' } });
  assert.equal(sse.body_kind, 'event-stream');
  const flat = probe.errorShape({ status: 400, response: { error: 'unsupported_version', code: 400, status: 'https://x.example.net/s' } });
  assert.deepEqual(flat.codes, [400, 'unsupported_version']);
  const many = probe.errorShape({ status: 400, response: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i])) });
  assert.equal(many.keys.length, 20);
  const coded = probe.errorShape({ status: 400, response: {
    code: 'c1', type: 'c2', status: 'c3', error: { code: 'c4', type: 'c5', data: { code: 'c6', type: 'c7' } },
    messages: Array.from({ length: 8 }, (_, i) => ({ type: `t${i}`, code: `m${i}` })),
  } });
  assert.equal(coded.codes.length, 10);
  const urlKeys = probe.errorShape({ status: 400, response: { 'https://x.example.net/k': 1, error: { 'https://x.example.net/e': 1, code: 'c' } } });
  assert.deepEqual(urlKeys.keys, ['other', 'error']);
  assert.deepEqual(urlKeys.error_keys, ['other', 'code']);
  const hex40 = 'a'.repeat(4) + '0123456789abcdef0123456789abcdef0123';
  const uuid = 'a23e4567-e89b-12d3-a456-426614174000';
  const ids = probe.errorShape({ status: 400, response: {
    [uuid]: 1, sess_9f3a77c1e2d4b8a0f6c3: 1,
    error: { 'mall-x.example.com': 1, abcdefghijklmno12: 1, code: 'mall-x.example.com', type: hex40, data: { code: 'invalid_request', type: 'sess_9f3a77c1e2d4b8a0f6c3' } },
    messages: [{ type: 'error', code: -32600 }, { code: 'store:12345' }],
  } });
  assert.deepEqual(ids.keys, ['other', 'other', 'error', 'messages']);
  assert.deepEqual(ids.codes, ['invalid_request', 'error', -32600]);
  assert.deepEqual(ids.error_keys, ['other', 'other', 'code', 'type', 'data']);
  for (const v of ['version_unsupported', 'invalid_request', 'E1001', 'not-found']) assert.equal(probe.safeCode(v), v);
  for (const v of ['mall-x.example.com', 'a:b', '9abc', hex40, uuid, 'sess_9f3a77c1e2d4b8a0f6c3', 'abcdefghijklmno12', 'x'.repeat(41)]) {
    assert.equal(probe.safeCode(v), 'other', v);
  }
  assert.deepEqual(coded.codes.slice(0, 7), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
});

test('initialize refused: stops at initialize with its shape, two requests, no tools/list', async () => {
  const cases = [
    [() => json(400, { error: 'Unsupported protocol version' }), 'http_4xx'],
    [(b) => json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32602, message: 'bad params' } }), 'mcp_error'],
    [() => new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } }), 'http_403'],
    // A non-200 is a refusal even when its body looks like a result.
    [(b) => json(400, { jsonrpc: '2.0', id: b.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }), 'http_4xx'],
  ];
  for (const [answer, reason] of cases) {
    const store = fakeStore({ initialize: answer });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'initialize', reason);
    assert.equal(r.steps.initialize.reason, reason);
    assert.ok(r.steps.initialize.error_shape, reason);
    assert.equal(r.steps.tools_list, undefined);
    assert.equal(r.steps.initialized, undefined);
    assert.equal(store.calls.length, 2);
  }
});

test('initialize without a session id: tools/list goes without one; an invalid id is never echoed', async () => {
  const initOk = (sid, pv = '2025-06-18') => (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { protocolVersion: pv, capabilities: {} } }),
    { status: 200, headers: { 'content-type': 'application/json', ...(sid == null ? {} : { 'mcp-session-id': sid }) } });
  for (const [sid, session] of [[null, 'none'], ['bad id with spaces', 'invalid'], ['x'.repeat(257), 'invalid']]) {
    const store = fakeStore({ initialize: initOk(sid) });
    const out = sink();
    await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.steps.initialize.session, session);
    assert.equal(r.steps.initialize.server_name, 'none');
    assert.equal(r.stopped_at, 'tools_list');
    assert.equal(store.calls[3].body.method, 'tools/list');
    for (const c of store.calls) assert.equal(c.headers['mcp-session-id'], undefined);
    if (sid) assert.ok(!out.text().includes(sid.slice(0, 20)), 'an invalid session id reached the output');
  }
  // A protocol version that is not date-shaped is reported as other and never sent back as a header.
  const store = fakeStore({ initialize: initOk(SESSION_ID, 'v9 latest') });
  const out = sink();
  await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.initialize.protocol_version, 'other');
  assert.equal(r.steps.tools_list.reason, 'ok');
  assert.equal(store.calls[3].headers['mcp-session-id'], SESSION_ID);
  assert.equal(store.calls[3].headers['mcp-protocol-version'], undefined);
});

test('initialize answered as an event stream is read', async () => {
  const store = fakeStore({
    initialize: (b) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, logging: {} }, serverInfo: { name: 'cafe24-ucp' } } })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': SESSION_ID } }),
  });
  const out = sink();
  await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.initialize.reason, 'ok');
  assert.equal(r.steps.initialize.protocol_version, '2025-03-26');
  assert.equal(r.steps.initialize.server_name, 'cafe24-ucp');
  assert.deepEqual(r.steps.initialize.server_capabilities, ['tools', 'logging']);
  assert.equal(r.steps.tools_list.reason, 'ok');
  assert.equal(store.calls[3].headers['mcp-protocol-version'], '2025-03-26');
  assert.equal(r.trace[1].content_type, 'event-stream');
  // A server name that is not a plain label (a host, a token) is reported as other.
  for (const name of ['mall-x.example.com', 'sess_9f3a77c1e2d4b8a0f6c3']) {
    const s2 = fakeStore({
      initialize: (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name } } }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': SESSION_ID } }),
    });
    const o2 = sink();
    await probe.main(['--store', STORE], { env: ENV, stdout: o2, fetchImpl: s2.fetchImpl });
    assert.equal(reportOf(o2).steps.initialize.server_name, 'other', name);
    assert.ok(!o2.text().includes(name), name);
  }
});

test('the transport keeps the handshake in order: initialize first only, initialized only right after it', async () => {
  const ok = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'mcp-session-id': SESSION_ID } });
  const post = (method, extra = {}) => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method, ...extra }) });
  const list = post('tools/list');
  // initialize after another API call.
  let trace = [];
  let f = probe.guardedFetch({ baseFetch: ok, store: STORE, trace });
  await f(ENDPOINT, list);
  await assert.rejects(f(ENDPOINT, post('initialize')), /initialize_not_first/);
  // initialized without a successful initialize (session not marked initialized).
  trace = [];
  f = probe.guardedFetch({ baseFetch: ok, store: STORE, trace });
  await f(ENDPOINT, post('initialize'));
  await assert.rejects(f(ENDPOINT, post('notifications/initialized')), /initialized_out_of_order/);
  // initialized twice, or after tools/list.
  for (const seq of [['initialize', 'notifications/initialized', 'notifications/initialized'], ['initialize', 'tools/list', 'notifications/initialized']]) {
    trace = [];
    const session = { id: null, protocolVersion: null, issued: null, initialized: false };
    f = probe.guardedFetch({ baseFetch: ok, store: STORE, trace, session });
    await f(ENDPOINT, post(seq[0]));
    session.initialized = true;
    await f(ENDPOINT, post(seq[1]));
    await assert.rejects(f(ENDPOINT, post(seq[2])), /initialized_out_of_order/, seq.join(' > '));
  }
  // A second initialize, even straight after the first.
  trace = [];
  f = probe.guardedFetch({ baseFetch: ok, store: STORE, trace });
  await f(ENDPOINT, post('initialize'));
  await assert.rejects(f(ENDPOINT, post('initialize')), /initialize_not_first/);
  // The session id is echoed to the API host only: never to the profile host, never on initialize itself.
  const seen = [];
  const session = { id: SESSION_ID, protocolVersion: '2025-06-18', issued: 'issued', initialized: true };
  f = probe.guardedFetch({ baseFetch: async (u, init) => { seen.push(init.headers || {}); return json(200, {}); }, store: STORE, trace: [], session });
  await f(`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET', headers: {} });
  await f(ENDPOINT, post('initialize', { id: 1 }));
  await f(ENDPOINT, list);
  assert.deepEqual(seen.map((h) => h['mcp-session-id'] ?? null), [null, null, SESSION_ID]);
  assert.equal(probe.MAX_REQUESTS, 6);
});

test('a refused search reports its shape (codes, data keys, content codes, mentions), never its text; no lookup', async () => {
  const MARK = 'CALLERR-MARKER';
  const cases = [
    {
      answer: (b) => json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32001, message: `${MARK} UCP version negotiation failed`, data: { code: 'version_unsupported', supported: ['DATAVALUE-MARKER'] } } }),
      check: (s) => {
        assert.equal(s.reason, 'mcp_error');
        assert.equal(s.mcp_error_code, -32001);
        assert.equal(s.error_shape.body_kind, 'json');
        assert.deepEqual(s.error_shape.error_keys, ['code', 'message', 'data']);
        assert.deepEqual(s.error_shape.data_keys, ['code', 'supported']);
        assert.deepEqual(s.error_shape.codes, [-32001, 'version_unsupported']);
        assert.ok(s.error_shape.message_mentions.includes('version'));
        assert.ok(s.error_shape.message_mentions.includes('negotiat'));
        assert.ok(!s.error_shape.message_mentions.includes('permission'));
      },
    },
    {
      answer: (b) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32001, message: `${MARK} permission denied for anonymous agents`, data: { type: 'auth_required' } } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      check: (s) => {
        assert.equal(s.error_shape.body_kind, 'event-stream');
        assert.deepEqual(s.error_shape.codes, [-32001, 'auth_required']);
        assert.deepEqual(s.error_shape.data_keys, ['type']);
        assert.ok(s.error_shape.message_mentions.includes('permission'));
        assert.ok(s.error_shape.message_mentions.includes('denied'));
      },
    },
    {
      answer: (b) => json(200, { jsonrpc: '2.0', id: b.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ messages: [{ type: 'error', code: 'login_required', content: `${MARK} please login first` }] }) }, { type: 'text', text: MARK }] } }),
      check: (s) => {
        assert.notEqual(s.reason, 'ok');
        assert.deepEqual(s.error_shape.content_codes, ['error', 'login_required']);
        assert.ok(s.error_shape.content_mentions.includes('login'));
      },
    },
  ];
  for (const { answer, check } of cases) {
    const store = fakeStore({ search_catalog: answer });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'search');
    check(r.steps.search);
    assert.equal(r.steps.lookup, undefined);
    assert.equal(store.calls.length, 5);
    assert.ok(!out.text().includes(MARK), 'error text reached the output');
    assert.ok(!out.text().includes('DATAVALUE-MARKER'), 'a data value reached the output');
  }
});

test('a refused lookup reports its shape; an ok search and lookup carry none', async () => {
  const store = fakeStore({ lookup_catalog: (b) => json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32602, message: 'Invalid params: schema', data: { code: 'invalid_request' } } }) });
  const out = sink();
  await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.search.reason, 'ok');
  assert.equal(r.steps.search.error_shape, undefined);
  assert.equal(r.steps.lookup.reason, 'mcp_error');
  assert.deepEqual(r.steps.lookup.error_shape.codes, [-32602, 'invalid_request']);
  assert.ok(r.steps.lookup.error_shape.message_mentions.includes('schema'));
  // Data key names go through the label check like every other key.
  const odd = probe.errorShape({ status: 200, response: { jsonrpc: '2.0', id: 1, error: { code: -32001, data: { 'mall-x.example.com': 1, sess_9f3a77c1e2d4b8a0f6c3: 2, reason: 'x' } } } });
  assert.deepEqual(odd.data_keys, ['other', 'other', 'reason']);
  const okStore = fakeStore();
  const okOut = sink();
  await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: okOut, fetchImpl: okStore.fetchImpl });
  const ok = reportOf(okOut);
  assert.equal(ok.steps.lookup.reason, 'ok');
  assert.equal(ok.steps.lookup.error_shape, undefined);
});

test('search tool error: no lookup is sent', async () => {
  const store = fakeStore({
    search_catalog: (b) => json(200, { jsonrpc: '2.0', id: b.id, result: { isError: true, content: [{ type: 'text', text: SECRET_TITLE }] } }),
  });
  const out = sink();
  await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.search.reason, 'tool_error');
  assert.equal(r.steps.lookup, undefined);
  assert.equal(store.calls.length, 5);
  assertNoSecretsIn(out.text());
});

test('search_catalog not listed: not called', async () => {
  const store = fakeStore({ 'tools/list': (b) => json(200, { jsonrpc: '2.0', id: b.id, result: { tools: [{ name: 'create_checkout' }] } }) });
  const out = sink();
  await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.search.reason, 'tool_not_listed');
  assert.equal(store.calls.length, 4);
});

test('the transport refuses everything but the read calls, before anything is sent', async () => {
  const sent = [];
  const base = async (url) => { sent.push(url); return json(200, {}); };
  const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
  const refusals = [
    [`https://elsewhere.example.com/.well-known/ucp`, { method: 'GET' }, 'host_not_store'],
    [`https://${STORE}2.cafe24.com/.well-known/ucp`, { method: 'GET' }, 'host_not_store'],
    [`http://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET' }, 'not_plain_https'],
    [`https://${PROFILE_HOST}:8443/.well-known/ucp`, { method: 'GET' }, 'not_plain_https'],
    [`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'POST' }, 'profile_host_path'],
    [`https://${PROFILE_HOST}/products`, { method: 'GET' }, 'profile_host_path'],
    [ENDPOINT, { method: 'GET' }, 'api_host_method'],
    [ENDPOINT, { method: 'POST', body: 'not json' }, 'body_not_json'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'resources/read' }), 'rpc_method'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'prompts/get' }), 'rpc_method'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'notifications/cancelled' }), 'rpc_method'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'initialized_out_of_order'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_checkout' } }), 'tool_not_read_only'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'complete_checkout' } }), 'tool_not_read_only'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_cart' } }), 'tool_not_read_only'],
    [ENDPOINT, post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_order' } }), 'tool_not_read_only'],
  ];
  for (const [url, init, why] of refusals) {
    const trace = [];
    const f = probe.guardedFetch({ baseFetch: base, store: STORE, trace });
    await assert.rejects(f(url, init), (e) => e.code === 'PROBE_REFUSED' && e.message.endsWith(why), `${url} ${why}`);
    assert.equal(trace[0].refused, why);
  }
  assert.equal(sent.length, 0);
});

test('the transport stops at the request cap', async () => {
  const sent = [];
  const trace = [];
  const f = probe.guardedFetch({ baseFetch: async (u) => { sent.push(u); return json(200, {}); }, store: STORE, trace });
  for (let i = 0; i < probe.MAX_REQUESTS; i += 1) await f(`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET' });
  await assert.rejects(f(`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET' }), /request_cap/);
  assert.equal(sent.length, probe.MAX_REQUESTS);
});

test('input refusals exit 2 and send nothing', async () => {
  const cases = [
    [[], ENV],
    [['--store', 'evil.example.com'], ENV],
    [['--store', 'a.b'], ENV],
    [['--store', '-bad'], ENV],
    [['--store', STORE, '--query', 'toner; drop'], ENV],
    [['--store', STORE, '--query', 'x'.repeat(61)], ENV],
    [['--store', STORE, '--country', 'KOR'], ENV],
    [['--store', STORE, '--store', 'other'], ENV],
    [['--store', STORE, '--extra'], ENV],
    [['--store', STORE], {}],
    [['--store', STORE], { UCP_AGENT_PROFILE_URL: 'http://agent.example.org/.well-known/ucp-agent' }],
  ];
  for (const [argv, env] of cases) {
    const store = fakeStore();
    const out = sink();
    const code = await probe.main(argv, { env, stdout: out, fetchImpl: store.fetchImpl });
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(reportOf(out).verdict, 'INPUT_REFUSED');
    assert.equal(store.calls.length, 0);
  }
});

test('a signing key or credential in the environment never reaches the store', async () => {
  const { privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const saved = { ...process.env };
  process.env.UCP_AGENT_SIGNING_PRIVATE_KEY = privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.UCP_AGENT_SIGNING_KEY_ID = 'probe-test-kid';
  process.env.UCP_AGENT_CREDENTIAL = 'credential-marker';
  try {
    const store = fakeStore();
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.tier.tier, 'anonymous');
    assertAnonymous(store.calls);
    assert.ok(!JSON.stringify(store.calls).includes('credential-marker'));
    assert.ok(!out.text().includes('credential-marker'));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('a client that reports any tier but anonymous is refused before any request', async () => {
  const { createUcpBuyerAgentClient } = require('../src/services/ucpBuyerAgentClient');
  const reports = [
    { tier: 'signed' }, { signs_requests: true }, { has_credential: true }, { has_client_credentials: true },
  ];
  for (const override of reports) {
    const store = fakeStore();
    const createClient = (opts) => {
      const real = createUcpBuyerAgentClient(opts);
      return { ...real, describeTier: () => ({ ...real.describeTier(), ...override }) };
    };
    const out = sink();
    const code = await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl, createClient });
    assert.equal(code, 0);
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'tier', JSON.stringify(override));
    assert.equal(r.steps.tier.reason, 'credential_tier_refused');
    assert.equal(store.calls.length, 0);
  }
});

test('profile summary: handler names, unsafe names, version overlap', () => {
  const s = probe.summarizeProfile(profile({ handlers: { 'com.example.tokens': [{}], 'bad name<script>': [{}] } }), API_HOST);
  assert.equal(s.payment_handler_count, 2);
  assert.deepEqual(s.payment_handlers, ['com.example.tokens', 'other']);
  const both = probe.summarizeProfile({ ucp: { version: '2026-08-25', supported_versions: ['2026-04-08'] } }, API_HOST);
  assert.equal(both.version_overlap, true);
  const none = probe.summarizeProfile({ ucp: {} }, API_HOST);
  assert.equal(none.version_overlap, null);
});

test('URL-shaped names from the store come out as other: handler, capability, service, tool', () => {
  const p = profile({ handlers: { 'https://pay.example.net/x': [{}], 'pay.example.net/x': [{}], 'com.example.tokens': [{}] } });
  p.ucp.capabilities['https://cap.example.net/c'] = [{ version: '2026-08-25' }];
  p.ucp.services['https://svc.example.net/s'] = [{ version: '2026-08-25', transport: 'mcp//x' }];
  const s = probe.summarizeProfile(p, API_HOST);
  assert.deepEqual(s.payment_handlers, ['other', 'other', 'com.example.tokens']);
  assert.ok(s.capabilities.some((c) => c.name === 'other'));
  assert.ok(s.capabilities.some((c) => c.name === 'dev.ucp.shopping.checkout'));
  const svc = s.services.filter((x) => x.service === 'other');
  assert.ok(svc.length >= 1);
  assert.ok(svc.every((x) => x.transport === 'other'));
  const text = JSON.stringify(s);
  assert.ok(!text.includes('example.net'), text);
  const listed = {
    status: 200,
    response: { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'https://tool.example.net/t' }, { name: 'search_catalog' }] } },
  };
  assert.deepEqual(probe.classifyToolsList(listed).tools, ['other', 'search_catalog']);
});

test('trace paths: our own request paths are kept, anything else is other', async () => {
  const trace = [];
  const f = probe.guardedFetch({ baseFetch: async () => json(200, {}), store: STORE, trace });
  await f(`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET' });
  await assert.rejects(f(`https://${PROFILE_HOST}//x.example.net/y`, { method: 'GET' }));
  assert.equal(trace[0].path, '/.well-known/ucp');
  assert.equal(trace[1].path, 'other');
});

test('id shapes', () => {
  assert.equal(probe.idShape('gid://cafe24/Product/123'), 'gid');
  assert.equal(probe.idShape('123'), 'numeric');
  assert.equal(probe.idShape('P000ABC'), 'other');
  assert.equal(probe.idShape(''), 'none');
});

test('the ucp-agent header is skipped when the profile URL is not plain https', async () => {
  for (const url of [
    'https://agent.example.org/.well-known/ucp-agent?x=1',
    'https://agent.example.org/.well-known/ucp-agent#frag',
    'https://agent.example.org:8443/.well-known/ucp-agent',
    'https://user@agent.example.org/.well-known/ucp-agent',
    'https://agent.example.org/a"b',
    'https://agent.example.org/a b',
    'https://agent.example.org/a\\b',
    'https://agent.example.org',
  ]) {
    assert.equal(probe.agentHeaderFor(url), null, url);
    const store = fakeStore();
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: { UCP_AGENT_PROFILE_URL: url }, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    if (r.verdict === 'INPUT_REFUSED') { assert.equal(store.calls.length, 0, url); continue; }
    assert.equal(r.ucp_agent_header, 'skipped', url);
    for (const c of store.calls) {
      assert.ok(!Object.keys(c.headers).some((h) => h.toLowerCase() === 'ucp-agent'), `${url}: header sent to ${c.host}`);
    }
    assert.ok(r.trace.every((t) => !t.ucp_agent_sent), url);
  }
  assert.equal(probe.agentHeaderFor('https://agent.example.org/.well-known/ucp-agent'),
    'profile="https://agent.example.org/.well-known/ucp-agent"');
  assert.equal(probe.agentHeaderFor('https://agent.example.org:443/.well-known/ucp-agent'),
    'profile="https://agent.example.org:443/.well-known/ucp-agent"');
  assert.equal(probe.agentHeaderFor('http://agent.example.org/.well-known/ucp-agent'), null);
  assert.equal(probe.agentHeaderFor(undefined), null);
});

test('the transport adds ucp-agent only to read calls on the API host, and a header the caller set wins', async () => {
  const seen = [];
  const baseFetch = async (url, init) => { seen.push(init.headers || {}); return json(200, { jsonrpc: '2.0', id: 1, result: {} }); };
  const session = { id: null, protocolVersion: null, issued: null, initialized: false, agentHeader: 'profile="https://agent.example.org/p"' };
  const f = probe.guardedFetch({ baseFetch, store: STORE, trace: [], session });
  await f(`https://${PROFILE_HOST}/.well-known/ucp`, { method: 'GET', headers: {} });
  await f(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'initialize' }), headers: {} });
  await f(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'tools/list' }), headers: { 'content-type': 'application/json' } });
  await f(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'search_catalog' } }), headers: { 'UCP-Agent': 'caller-value' } });
  await f(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'lookup_catalog' } }) });
  assert.equal(seen[0]['ucp-agent'], undefined);
  assert.equal(seen[1]['ucp-agent'], undefined);
  assert.equal(seen[2]['ucp-agent'], 'profile="https://agent.example.org/p"');
  assert.equal(seen[2]['content-type'], 'application/json');
  assert.equal(seen[3]['ucp-agent'], undefined);
  assert.equal(seen[3]['UCP-Agent'], 'caller-value');
  assert.equal(seen[4]['ucp-agent'], 'profile="https://agent.example.org/p"');
});

test('a refused search reads the UCP envelope in error.data: message codes, ucp version and status; never text or values', async () => {
  const MARK = 'ENVELOPE-MARKER';
  const cases = [
    {
      data: { ucp: { version: '2026-08-25', status: 'error' }, messages: [{ type: 'error', code: 'version_unsupported', content: MARK, path: '$.meta' }] },
      check: (s) => {
        assert.deepEqual(s.data_keys, ['ucp', 'messages']);
        assert.deepEqual(s.data_codes, ['error', 'version_unsupported']);
        assert.equal(s.data_ucp_version, '2026-08-25');
        assert.equal(s.data_ucp_status, 'error');
      },
    },
    {
      data: { ucp: { version: `v-${MARK}`, status: `https://evil.example/${MARK}` }, messages: [{ type: 'error', code: 'AbCdEfGh0123456789XyZ' }, { code: `x ${MARK}` }] },
      check: (s) => {
        assert.deepEqual(s.data_codes, ['error']);
        assert.equal(s.data_ucp_version, 'other');
        assert.equal(s.data_ucp_status, 'other');
      },
    },
    {
      data: { ucp: MARK, code: 'agent_header_required' },
      check: (s) => {
        assert.deepEqual(s.data_codes, ['agent_header_required']);
        assert.equal(s.data_ucp_version, undefined);
        assert.equal(s.data_ucp_status, undefined);
      },
    },
    {
      data: MARK,
      check: (s) => {
        assert.equal(s.data_keys, undefined);
        assert.equal(s.data_codes, undefined);
        assert.equal(s.data_ucp_version, undefined);
      },
    },
  ];
  for (const { data, check } of cases) {
    const store = fakeStore({ search_catalog: (b) => json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32001, message: MARK, data } }) });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const r = reportOf(out);
    assert.equal(r.stopped_at, 'search');
    assert.equal(r.steps.search.mcp_error_code, -32001);
    check(r.steps.search.error_shape);
    assert.ok(!out.text().includes(MARK), 'envelope text or a value reached the output');
    assert.ok(!out.text().includes('AbCdEfGh0123456789XyZ'), 'a token-shaped code reached the output');
  }
});

// ---- R6: store calls take the gateway's merchant-door transport (direct, or the relay when MERCHANT_DOOR_RELAY=on).
const nodeHttps = require('node:https');
const { EventEmitter } = require('node:events');
const { resetMerchantDoorRelayState, METADATA_IDENTITY_URL } = require('../src/services/doorRelay/relayFetch');

const RELAY = 'https://door-relay.example';
const RELAY_ENV_KEYS = ['MERCHANT_DOOR_RELAY', 'MERCHANT_DOOR_RELAY_URL'];

function relayJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ aud: RELAY, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
}

/** Swap node:https.request (direct transport) and globalThis.fetch (metadata + relay); restore afterwards. */
async function withTransportStubs(relayEnv, body) {
  const saved = Object.fromEntries(RELAY_ENV_KEYS.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  const realRequest = nodeHttps.request;
  const httpsCalls = [];
  const fetchCalls = [];
  const store = fakeStore();
  for (const k of RELAY_ENV_KEYS) delete process.env[k];
  Object.assign(process.env, relayEnv);
  resetMerchantDoorRelayState();
  nodeHttps.request = (url, opts) => {
    httpsCalls.push({ hostname: url && url.hostname ? url.hostname : String(url) });
    const req = new EventEmitter();
    req.write = () => true;
    req.destroy = () => {};
    req.setTimeout = () => req;
    req.end = () => process.nextTick(() => req.emit('error', Object.assign(new Error('stopped here'), { code: 'ECONNRESET' })));
    return req;
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (u.startsWith(METADATA_IDENTITY_URL)) return new Response(relayJwt(), { status: 200 });
    if (u === `${RELAY}/v1/fetch`) {
      const hop = JSON.parse(init.body);
      const res = await store.fetchImpl(hop.url, {
        method: hop.method,
        headers: Object.fromEntries(hop.headers || []),
        body: typeof hop.body_b64 === 'string' ? Buffer.from(hop.body_b64, 'base64').toString('utf8') : undefined,
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      return new Response(JSON.stringify({ status: res.status, headers: [...res.headers.entries()], body_b64: bytes.toString('base64') }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch to ${u}`);
  };
  try {
    return await body({ store, httpsCalls, fetchCalls, relayHops: () => fetchCalls.filter((c) => c.url === `${RELAY}/v1/fetch`) });
  } finally {
    globalThis.fetch = realFetch;
    nodeHttps.request = realRequest;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetMerchantDoorRelayState();
  }
}

test('relay on: every store call goes through the relay, the guard still rules, nothing goes direct', async () => {
  await withTransportStubs({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY }, async ({ store, httpsCalls, relayHops }) => {
    const out = sink();
    const code = await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out });
    assert.equal(code, 0, out.text());
    const r = reportOf(out);
    assert.equal(r.transport, 'relay');
    assert.equal(r.stopped_at, 'done', out.text());
    assert.equal(httpsCalls.length, 0, 'a store call went direct');
    const hops = relayHops().map((c) => JSON.parse(c.init.body));
    assert.equal(hops.length, 6);
    assert.deepEqual(hops.map((h) => new URL(h.url).hostname), [PROFILE_HOST, API_HOST, API_HOST, API_HOST, API_HOST, API_HOST]);
    assert.deepEqual(hops.map((h) => h.method), ['GET', 'POST', 'POST', 'POST', 'POST', 'POST']);
    // The store saw the same requests as on the direct path: session echoed, the agent header on read calls only.
    assert.deepEqual(store.calls.map((c) => c.body ? c.body.method : null),
      [null, 'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call']);
    for (const c of store.calls.slice(2)) assert.equal(c.headers['mcp-session-id'], SESSION_ID);
    for (const c of store.calls.slice(0, 3)) assert.equal(c.headers['ucp-agent'], undefined);
    for (const c of store.calls.slice(3)) assert.equal(c.headers['ucp-agent'], `profile="${ENV.UCP_AGENT_PROFILE_URL}"`);
    assert.equal(r.steps.initialize.session, 'issued');
    assertAnonymous(store.calls);
    assertNoSecretsIn(out.text());
    assert.ok(!out.text().includes('door-relay.example'), 'the relay URL reached the output');
    assert.ok(!out.text().includes(SESSION_ID));
  });
});

test('relay on: the guard refuses before the relay is reached', async () => {
  await withTransportStubs({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY }, async ({ httpsCalls, relayHops }) => {
    const out = sink();
    const createClient = (opts) => ({
      describeTier: () => ({ tier: 'anonymous', signs_requests: false, has_credential: false, profile_url: opts.profileUrl }),
      discoverEndpoint: async () => {
        await opts.merchantFetchImpl('https://elsewhere.example/.well-known/ucp', { method: 'GET' });
        return null;
      },
    });
    await probe.main(['--store', STORE], { env: ENV, stdout: out, createClient });
    const r = reportOf(out);
    assert.equal(r.steps.profile.reason, 'probe_refused');
    assert.equal(r.trace[0].refused, 'host_not_store');
    assert.equal(relayHops().length, 0);
    assert.equal(httpsCalls.length, 0);
  });
});

test('relay on without a valid URL: input refused, exit 2, nothing sent anywhere', async () => {
  for (const url of [undefined, '', 'http://door-relay.example', 'not a url']) {
    const env = { MERCHANT_DOOR_RELAY: 'on', ...(url === undefined ? {} : { MERCHANT_DOOR_RELAY_URL: url }) };
    await withTransportStubs(env, async ({ store, httpsCalls, fetchCalls }) => {
      const out = sink();
      const code = await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out });
      assert.equal(code, 2, String(url));
      const r = reportOf(out);
      assert.equal(r.verdict, 'INPUT_REFUSED');
      assert.ok(r.errors.some((e) => e.includes('MERCHANT_DOOR_RELAY')));
      assert.equal(httpsCalls.length + fetchCalls.length + store.calls.length, 0, String(url));
    });
  }
});

test('relay off: store calls go direct (node:https), the relay and metadata server are never called', async () => {
  for (const env of [{}, { MERCHANT_DOOR_RELAY: 'off', MERCHANT_DOOR_RELAY_URL: RELAY }]) {
    await withTransportStubs(env, async ({ httpsCalls, fetchCalls }) => {
      const out = sink();
      const code = await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out });
      assert.equal(code, 0, out.text());
      const r = reportOf(out);
      assert.equal(r.transport, 'direct');
      assert.equal(r.stopped_at, 'profile');
      assert.equal(fetchCalls.length, 0);
      assert.ok(httpsCalls.length >= 1);
      assert.ok(httpsCalls.every((c) => c.hostname === PROFILE_HOST), JSON.stringify(httpsCalls));
    });
  }
});

test('transport labels', () => {
  assert.equal(probe.transportFromEnv({}), 'direct');
  assert.equal(probe.transportFromEnv({ MERCHANT_DOOR_RELAY: 'off', MERCHANT_DOOR_RELAY_URL: RELAY }), 'direct');
  assert.equal(probe.transportFromEnv({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY }), 'relay');
  assert.equal(probe.transportFromEnv({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: 'http://door-relay.example' }), 'relay_unconfigured');
  assert.equal(probe.transportFromEnv({ MERCHANT_DOOR_RELAY: 'on' }), 'relay_unconfigured');
});

test('an injected fetch is reported as injected', async () => {
  const store = fakeStore();
  const out = sink();
  await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  assert.equal(reportOf(out).transport, 'injected');
});

// ---- R7: input-schema shapes of the read tools, the wider fixed vocabulary, and the profile-URL echo flag.
const SCHEMA_MARK = 'SCHEMA-TEXT-MARKER';

function cafeLikeSearchSchema() {
  return {
    type: 'object',
    title: SCHEMA_MARK,
    description: SCHEMA_MARK,
    properties: {
      meta: {
        type: 'object',
        description: SCHEMA_MARK,
        properties: {
          'ucp-agent': {
            type: 'object',
            properties: {
              profile: { type: 'string', format: 'uri', pattern: `^https://${SCHEMA_MARK}`, examples: [SCHEMA_MARK] },
              version: { type: 'string', const: '2026-08-25' },
            },
            required: ['profile', 'version'],
            additionalProperties: false,
          },
        },
        required: ['ucp-agent'],
      },
      catalog: {
        type: 'object',
        properties: {
          query: { type: 'string', description: SCHEMA_MARK },
          context: { $ref: `#/${SCHEMA_MARK}` },
          pagination: { type: 'object', properties: { limit: { type: 'integer', default: 10 } } },
          sort: { type: ['string', 'null'], enum: ['relevance', 'price_asc', `https://${SCHEMA_MARK}.example/x`, null] },
        },
      },
    },
    required: ['meta', 'catalog'],
  };
}

test('schemaShape: types, names, required, format, labels; never a description, title, example or pattern value', () => {
  const shape = probe.schemaShape(cafeLikeSearchSchema());
  assert.equal(shape.type, 'object');
  assert.deepEqual(shape.required, ['meta', 'catalog']);
  assert.deepEqual(shape.properties.map(([k]) => k), ['meta', 'catalog']);
  const meta = shape.properties[0][1];
  assert.deepEqual(meta.required, ['ucp-agent']);
  const agent = meta.properties[0];
  assert.equal(agent[0], 'ucp-agent');
  assert.deepEqual(agent[1].required, ['profile', 'version']);
  assert.equal(agent[1].additional, false);
  assert.deepEqual(agent[1].properties, [
    ['profile', { type: 'string', format: 'uri', pattern: true }],
    ['version', { type: 'string', const: '2026-08-25' }],
  ]);
  const catalog = Object.fromEntries(shape.properties[1][1].properties);
  assert.deepEqual(catalog.context, { ref: true });
  assert.deepEqual(catalog.pagination.properties, [['limit', { type: 'integer', default: 10 }]]);
  assert.deepEqual(catalog.sort, { type: ['string', 'null'], enum: ['relevance', 'price_asc', 'other', 'other'] });
  assert.ok(!JSON.stringify(shape).includes(SCHEMA_MARK), 'schema text reached the shape');
});

test('schemaShape: unsafe keys and values come out as other; depth, width and node bounds hold', () => {
  const unsafe = probe.schemaShape({
    type: 'object',
    properties: { 'https://evil.example/x': { type: 'string' }, AbCdEfGh0123456789XyZ: { const: 'AbCdEfGh0123456789XyZ' } },
    required: ['https://evil.example/x'],
    format: 'https://evil.example/f',
  });
  assert.deepEqual(unsafe.properties.map(([k]) => k), ['other', 'other']);
  assert.deepEqual(unsafe.required, ['other']);
  assert.equal(unsafe.format, 'other');
  assert.equal(unsafe.properties[1][1].const, 'other');
  assert.ok(!JSON.stringify(unsafe).includes('evil.example'));

  let deep = { type: 'string' };
  for (let i = 0; i < 8; i += 1) deep = { type: 'object', properties: { n: deep } };
  let node = probe.schemaShape(deep);
  let levels = 0;
  while (node && node !== 'truncated' && node.properties) { node = node.properties[0][1]; levels += 1; }
  assert.equal(node, 'truncated');
  assert.equal(levels, 6);

  const wide = { type: 'object', properties: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { type: 'string' }])) };
  const w = probe.schemaShape(wide);
  assert.equal(w.properties.length, 20);
  assert.equal(w.properties_more, 10);

  const many = { type: 'object', properties: {} };
  for (let i = 0; i < 20; i += 1) many.properties[`a${i}`] = { type: 'object', properties: Object.fromEntries(Array.from({ length: 20 }, (_, j) => [`b${j}`, { type: 'string' }])) };
  const text = JSON.stringify(probe.schemaShape(many));
  assert.ok(text.includes('truncated'));
  assert.ok((text.match(/"type"/g) || []).length <= 120);

  const nested = probe.schemaShape({
    type: 'object',
    default: { leak: SCHEMA_MARK },
    additionalProperties: { type: 'string', description: SCHEMA_MARK },
    properties: { ids: { type: 'array', items: { type: 'string', format: 'uuid', description: SCHEMA_MARK } } },
  });
  assert.equal(nested.default, undefined);
  assert.equal(nested.additional, 'schema');
  assert.deepEqual(nested.properties, [['ids', { type: 'array', items: { type: 'string', format: 'uuid' } }]]);
  assert.ok(!JSON.stringify(nested).includes(SCHEMA_MARK));

  assert.equal(probe.schemaShape(undefined), 'absent');
  assert.equal(probe.schemaShape('x'), 'absent');
});

test('tools/list reports the input-schema shape of the read tools only', async () => {
  const store = fakeStore({
    'tools/list': (b) => json(200, { jsonrpc: '2.0', id: b.id, result: { tools: [
      { name: 'search_catalog', description: SCHEMA_MARK, inputSchema: cafeLikeSearchSchema() },
      { name: 'lookup_catalog' },
      { name: 'create_checkout', inputSchema: { type: 'object', properties: { secretfield: { type: 'string' } } } },
    ] } }),
  });
  const out = sink();
  await probe.main(['--store', STORE], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
  const r = reportOf(out);
  assert.equal(r.steps.tools_list.reason, 'ok');
  assert.deepEqual(Object.keys(r.steps.tools_list.input_schemas).sort(), ['lookup_catalog', 'search_catalog']);
  assert.equal(r.steps.tools_list.input_schemas.lookup_catalog, 'absent');
  assert.deepEqual(r.steps.tools_list.input_schemas.search_catalog.required, ['meta', 'catalog']);
  assert.ok(!out.text().includes('secretfield'), 'a non-read tool schema was reported');
  assert.ok(!out.text().includes(SCHEMA_MARK), 'schema text reached the output');
});

test('a refused search says whether it echoes our profile URL, and names the wider vocabulary; never the text', async () => {
  const cases = [
    { message: `invalid profile url ${ENV.UCP_AGENT_PROFILE_URL}: platform not registered, expected 2026-08-25`, echoes: true,
      words: ['url', 'regist', 'expected', '2026-08-25', 'invalid', 'profile'] },
    { message: 'Profile URL is malformed, missing, or unresolvable', echoes: false, words: ['malformed', 'missing', 'unresolv', 'url'] },
    { message: 'cached profile from an unknown host is not trusted', echoes: false, words: ['cache', 'unknown', 'host', 'trust'] },
  ];
  for (const { message, echoes, words } of cases) {
    const store = fakeStore({ search_catalog: (b) => json(200, { jsonrpc: '2.0', id: b.id,
      error: { code: -32001, message, data: { code: 'invalid_profile_url' } } }) });
    const out = sink();
    await probe.main(['--store', STORE, '--query', 'toner'], { env: ENV, stdout: out, fetchImpl: store.fetchImpl });
    const s = reportOf(out).steps.search.error_shape;
    assert.equal(s.body_echoes_profile_url, echoes, message);
    for (const w of words) assert.ok(s.message_mentions.includes(w), `${w} not mentioned for: ${message}`);
    assert.deepEqual(s.data_codes, ['invalid_profile_url']);
    assert.ok(!out.text().includes(ENV.UCP_AGENT_PROFILE_URL), 'our profile URL reached the output');
    assert.ok(!out.text().includes(message), 'the refusal text reached the output');
  }
  assert.equal(probe.errorShape({ response: { error: 'x' } }).body_echoes_profile_url, undefined);
});

test('mentions come from message text only, per source; keys and codes never count, and words match at a word start', () => {
  // Every vocabulary word appears as a KEY and inside a CODE; the human text holds exactly one word per source.
  const keyed = Object.fromEntries(probe.MENTION_WORDS.map((w) => [w, w]));
  const allWordsCode = probe.MENTION_WORDS.join('_');
  const body = {
    jsonrpc: '2.0', id: 1, ...keyed,
    error: {
      code: -32001, type: allWordsCode, message: 'the registry refused it', ...keyed,
      data: {
        ...keyed,
        ucp: { version: '2026-08-25', status: 'error' },
        code: 'invalid_profile_url',
        messages: [{ type: allWordsCode, code: 'invalid_profile_url', content: 'cache expired', path: 'version profile url' }],
      },
    },
  };
  const shape = probe.errorShape({ status: 200, response: body });
  assert.equal(shape.mentions, undefined);
  assert.deepEqual(shape.message_mentions, ['regist']);
  assert.deepEqual(shape.data_message_mentions, ['cache']);
  assert.ok(shape.data_codes.includes('invalid_profile_url'));
  // R6's real body shape: keys and codes only, no message text: no mentions at all.
  const r6 = probe.errorShape({ status: 200, response: { jsonrpc: '2.0', id: 1, error: { code: -32001, data: {
    ucp: { version: '2026-08-25', status: 'error' }, messages: [{ type: 'error', code: 'invalid_profile_url' }] } } } });
  assert.equal(r6.mentions, undefined);
  assert.equal(r6.message_mentions, undefined);
  assert.equal(r6.data_message_mentions, undefined);
  // A flat string error is human text (R2's 400 body was `{"error":"Session ID required"}`).
  const flat = probe.errorShape({ status: 400, response: { error: 'Session ID required' } });
  assert.equal(flat.mentions, undefined);
  assert.deepEqual(flat.message_mentions, ['session', 'required']);
  // Word-start matching.
  const w = (t) => probe.errorShape({ response: { raw: t } }).mentions;
  assert.deepEqual(w('more information here'), []);
  assert.deepEqual(w('an unknown platform'), ['unknown']);
  assert.ok(w('a known platform').includes('known'));
  assert.deepEqual(w('curl failed'), []);
  assert.ok(w('the URL is bad').includes('url'));
  assert.ok(w('not registered').includes('regist'));
  assert.ok(w('unauthorized').includes('unauth'));
  assert.ok(!w('unauthorized').includes('auth'));
  // isError content: plain text items are read whole, JSON items by their message fields only.
  const content = probe.errorShape({ status: 200, response: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [
    { type: 'text', text: JSON.stringify({ messages: [{ type: 'fetch', code: 'redirect', content: 'host blocked' }] }) },
    { type: 'text', text: 'try a different domain' },
  ] } } });
  assert.deepEqual(content.content_mentions, ['domain', 'host']);
});

test('schemaShape walks $defs / definitions and names local references; other references stay true', () => {
  const shape = probe.schemaShape({
    type: 'object',
    properties: {
      meta: { $ref: '#/$defs/Meta' },
      other: { $ref: 'https://evil.example/schema.json#/x' },
      odd: { $ref: '#/$defs/AbCdEfGh0123456789XyZ' },
      legacy: { $ref: '#/definitions/Catalog' },
    },
    $defs: {
      Meta: { type: 'object', properties: { 'ucp-agent': { type: 'object', required: ['profile'] } }, required: ['ucp-agent'] },
      'https://evil.example/d': { type: 'string' },
    },
    definitions: { Catalog: { type: 'object', description: SCHEMA_MARK } },
  });
  const props = Object.fromEntries(shape.properties);
  assert.deepEqual(props.meta, { ref: 'Meta' });
  assert.deepEqual(props.other, { ref: true });
  assert.deepEqual(props.odd, { ref: true });
  assert.deepEqual(props.legacy, { ref: 'Catalog' });
  assert.deepEqual(shape.defs.map(([n]) => n), ['Meta', 'other', 'Catalog']);
  assert.deepEqual(shape.defs[0][1].required, ['ucp-agent']);
  assert.deepEqual(shape.defs[0][1].properties, [['ucp-agent', { type: 'object', required: ['profile'] }]]);
  const text = JSON.stringify(shape);
  assert.ok(!text.includes('evil.example'));
  assert.ok(!text.includes(SCHEMA_MARK));
});
