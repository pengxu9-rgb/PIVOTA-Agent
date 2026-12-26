'use strict';

// The per-request recorder behind the `mcp tools/call complete` line (src/observability/mcpToolCallOutcome.js):
// how an answer becomes outcome / is_error / error_code, which observed fields survive, and the tier. The routes
// are pinned end to end by tests/mcp_tool_call_outcome_log.node.test.cjs; this file covers the branches a route
// test reaches only with a fault injected (the adapter throwing, the heartbeat committing).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createMcpToolCallRecorder,
  mcpCallerTier,
  jsonRpcErrorCode,
} = require('../src/observability/mcpToolCallOutcome');

const okOut = (result) => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });

test('an adapter answer with a result is ok; with isError it is a tool error carrying the observed code', () => {
  const ok = createMcpToolCallRecorder();
  ok.recordRpcResponse(okOut({ content: [] }));
  assert.deepEqual(ok.fields(200), { outcome: 'ok', is_error: false, error_code: null, error_class: null, degraded: false });

  const bad = createMcpToolCallRecorder();
  bad.observe({ error_code: 'NO_MERCHANT_OFFER', error_retriable: false });
  bad.recordRpcResponse(okOut({ isError: true, content: [] }));
  assert.deepEqual(bad.fields(200), {
    outcome: 'tool_error', is_error: true, error_code: 'NO_MERCHANT_OFFER', error_class: 'client', degraded: false,
  });

  const uncoded = createMcpToolCallRecorder();
  uncoded.recordRpcResponse(okOut({ isError: true, content: [] }));
  assert.equal(uncoded.fields(200).error_code, 'UNEXPECTED_ERROR');
  assert.equal(uncoded.fields(200).error_class, 'server', 'an uncurated exception is ours');
});

test('error_class: a retriable taxonomy code is a server fault; a non-retriable one is the caller\'s', () => {
  const retriable = createMcpToolCallRecorder();
  retriable.observe({ error_code: 'MERCHANT_UNAVAILABLE', error_retriable: true });
  retriable.recordRpcResponse(okOut({ isError: true }));
  assert.equal(retriable.fields(200).error_class, 'server');
  for (const code of ['UNKNOWN_TOOL', 'INVALID_ARGUMENTS', 'UNKNOWN_PRODUCT_ID', 'USER_AUTH_REQUIRED', 'OPERATION_NOT_ALLOWED']) {
    const r = createMcpToolCallRecorder();
    r.observe({ error_code: code });
    r.recordRpcResponse(okOut({ isError: true }));
    assert.equal(r.fields(200).error_class, 'client', code);
  }
  const rpcInternal = createMcpToolCallRecorder();
  rpcInternal.recordRpcResponse({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32603 } } });
  assert.equal(rpcInternal.fields(200).error_class, 'server');
  assert.equal(createMcpToolCallRecorder().fields(500).error_class, 'server');
  assert.equal(createMcpToolCallRecorder().fields(429).error_class, 'client');
  assert.equal(createMcpToolCallRecorder().fields(200).error_class, null);
});

test('toolLabel: the surface\'s verdict wins, then the advertised set; everything else is other', () => {
  const known = new Set(['search_catalog']);
  const registered = createMcpToolCallRecorder();
  registered.observe({ tool_registered: true });
  assert.equal(registered.toolLabel('recover_checkout', known), 'recover_checkout');
  const unknown = createMcpToolCallRecorder();
  unknown.observe({ tool_registered: false });
  assert.equal(unknown.toolLabel('search_catalog', known), 'other', 'the surface refused it on this call');
  const undispatched = createMcpToolCallRecorder();
  assert.equal(undispatched.toolLabel('search_catalog', known), 'search_catalog');
  assert.equal(undispatched.toolLabel('get_offers', known), 'other');
  assert.equal(undispatched.toolLabel('   search_catalog ', known), 'search_catalog');
  assert.equal(registered.toolLabel('has spaces', known), 'other');
  assert.equal(registered.toolLabel('x'.repeat(65), known), 'other');
  assert.equal(registered.toolLabel(42, known), 'other');
  assert.equal(undispatched.toolLabel('search_catalog', null), 'other');
});

test('a JSON-RPC error is named, not numbered', () => {
  const r = createMcpToolCallRecorder();
  r.recordRpcResponse({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'x' } } });
  assert.deepEqual(r.fields(200), {
    outcome: 'rpc_error', is_error: true, error_code: 'JSONRPC_INVALID_PARAMS', error_class: 'client', degraded: false,
  });
  assert.equal(jsonRpcErrorCode(-32001), 'JSONRPC_AUTHENTICATION_FAILED');
  assert.equal(jsonRpcErrorCode(-32000), 'JSONRPC_M32000');
  assert.equal(jsonRpcErrorCode('weird'), 'JSONRPC_UNKNOWN');
});

test('an adapter that threw is an internal error even on a committed 200 wire', () => {
  const r = createMcpToolCallRecorder();
  r.observe({ heartbeat_committed: true });
  r.recordInternalError();
  assert.deepEqual(r.fields(200), {
    outcome: 'internal_error', is_error: true, error_code: 'INTERNAL_ERROR', error_class: 'server', degraded: false,
    heartbeat_committed: true,
  });
});

test('with no answer recorded, the status decides: 4xx refused, 5xx internal, 2xx unknown', () => {
  assert.deepEqual(createMcpToolCallRecorder().fields(429), {
    outcome: 'refused', is_error: true, error_code: 'HTTP_429', error_class: 'client', degraded: false,
  });
  assert.deepEqual(createMcpToolCallRecorder().fields(503), {
    outcome: 'internal_error', is_error: true, error_code: 'HTTP_503', error_class: 'server', degraded: false,
  });
  assert.deepEqual(createMcpToolCallRecorder().fields(200), {
    outcome: 'unknown', is_error: true, error_code: null, error_class: null, degraded: false,
  });
});

// The refusals come from the real producer (src/guardrails/mcpCallerLimits.js limitRejectionResponse), one per
// reason it can refuse for, so a status the limiter starts writing for a reason is classified as it really is.
test('a caller-limit refusal: every 503 reason is shed / capacity; a rate or concurrency 429 stays refused / client', () => {
  const { limitRejectionResponse } = require('../src/guardrails/mcpCallerLimits');
  const SHED = ['shed', 'tier_concurrency', 'tier_rate'];
  const STATUS = { shed: 503, tier_concurrency: 503, tier_rate: 503, rate: 429, concurrency: 429 };
  for (const reason of [...SHED, 'rate', 'concurrency']) {
    const refusal = limitRejectionResponse({ reason, status: STATUS[reason], retryAfterSec: 3 }, { rpcId: 1, tier: 'anonymous' });
    assert.equal(refusal.status, STATUS[reason], reason);
    const r = createMcpToolCallRecorder();
    r.recordCallerLimitRefusal(refusal);
    if (SHED.includes(reason)) {
      assert.deepEqual(r.fields(refusal.status), {
        outcome: 'shed', is_error: true, error_code: 'MCP_CALLER_SHED', error_class: 'capacity', degraded: false,
      }, reason);
    } else {
      assert.deepEqual(r.fields(refusal.status), {
        outcome: 'refused', is_error: true, error_code: 'HTTP_429', error_class: 'client', degraded: false,
      }, reason);
    }
  }
});

test('shedding is never a server error; the door\'s own 503 after a failed dispatch still is', () => {
  const shed = createMcpToolCallRecorder();
  shed.recordCallerLimitRefusal({ status: 503 });
  assert.notEqual(shed.fields(503).error_class, 'server');
  assert.notEqual(shed.fields(503).outcome, 'internal_error');
  const failed = createMcpToolCallRecorder();
  failed.recordInternalError();
  assert.equal(failed.fields(503).outcome, 'internal_error');
  assert.equal(failed.fields(503).error_class, 'server');
  // A hostile or empty refusal never throws and never turns a 503 into shedding by accident.
  const odd = createMcpToolCallRecorder();
  odd.recordCallerLimitRefusal(null);
  odd.recordCallerLimitRefusal({ status: 'not a number' });
  assert.equal(odd.fields(503).outcome, 'internal_error');
});

test('a door-written tool error (the kill-switch refusal) is logged with its code', () => {
  const r = createMcpToolCallRecorder();
  r.recordToolError('OPERATION_NOT_ALLOWED');
  assert.equal(r.fields(200).outcome, 'tool_error');
  assert.equal(r.fields(200).error_code, 'OPERATION_NOT_ALLOWED');
});

test('observed fields are allowlisted and validated; degraded is the OR of its flags', () => {
  const r = createMcpToolCallRecorder();
  r.observe({
    result_count: 4, cache_hit: 'stale', lane: 'lane_a', lane_source: 'src_b', upstream_status: 'failed',
    upstream_degraded: true, fallback_used: true,
    query: 'never logged', raw_token: 'never logged', arguments: { a: 1 },
  });
  r.recordRpcResponse(okOut({ content: [] }));
  const fields = r.fields(200);
  assert.deepEqual(fields, {
    outcome: 'ok', is_error: false, error_code: null, error_class: null,
    result_count: 4, cache_hit: 'stale', lane: 'lane_a', lane_source: 'src_b', upstream_status: 'failed',
    degraded: true, upstream_degraded: true, fallback_used: true,
  });

  const bad = createMcpToolCallRecorder();
  bad.observe({
    result_count: -1, cache_hit: 'maybe', lane: 'has spaces', error_code: 'lower', upstream_timeout: 'yes',
  });
  bad.recordRpcResponse(okOut({}));
  assert.deepEqual(bad.fields(200), { outcome: 'ok', is_error: false, error_code: null, error_class: null, degraded: false });
});

test('only a bounded Shopify count reaches the completion log on success', async () => {
  const { MAX_ITEMS_CEILING } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  for (const count of [0, 1, MAX_ITEMS_CEILING, MAX_ITEMS_CEILING + 1, -1, 1.5, '1', null, ['private']]) {
    const r = createMcpToolCallRecorder();
    r.observe({ result_count: 0, shopify_result_count: count, shopify_catalog_results: ['private'] });
    r.recordRpcResponse(okOut({ content: [] }));
    const fields = r.fields(200);
    assert.equal(fields.result_count, 0);
    assert.equal(fields.shopify_result_count, [0, 1, MAX_ITEMS_CEILING].includes(count) ? count : undefined);
    assert.equal('shopify_catalog_results' in fields, false);
    r.recordInternalError();
    assert.equal('shopify_result_count' in r.fields(500), false);
  }
});

test('error_reason: a listed label is logged beside the tool error it explains; anything else is dropped', () => {
  const { MCP_TOOL_ERROR_REASONS } = require('../src/observability/mcpToolErrorReasons');
  for (const reason of MCP_TOOL_ERROR_REASONS) {
    const r = createMcpToolCallRecorder();
    r.observe({ error_code: 'IDEMPOTENCY_CONFLICT', error_retriable: false, error_reason: reason });
    r.recordRpcResponse(okOut({ isError: true, content: [] }));
    assert.deepEqual(r.fields(200), {
      outcome: 'tool_error', is_error: true, error_code: 'IDEMPOTENCY_CONFLICT', error_class: 'client', error_reason: reason, degraded: false,
    }, reason);
  }
  // Not a listed label: a key, free text, a near miss, another type. The line keeps its code and says no more.
  for (const reason of ['idem-key-as-sent-0001', 'a caller wrote this', 'idempotency_key_too_short ', 'Idempotency_Key_Too_Short', '', 7, true, null, ['in_flight'], { reason: 'in_flight' }]) {
    const r = createMcpToolCallRecorder();
    r.observe({ error_code: 'IDEMPOTENCY_CONFLICT', error_retriable: false, error_reason: reason });
    r.recordRpcResponse(okOut({ isError: true, content: [] }));
    assert.deepEqual(r.fields(200), {
      outcome: 'tool_error', is_error: true, error_code: 'IDEMPOTENCY_CONFLICT', error_class: 'client', degraded: false,
    }, JSON.stringify(reason));
  }
});

test('error_reason is logged only on a tool error: never on an ok answer, a protocol error, a refusal or a shed call', () => {
  const ok = createMcpToolCallRecorder();
  ok.observe({ error_reason: 'in_flight' });
  ok.recordRpcResponse(okOut({ content: [] }));
  assert.equal('error_reason' in ok.fields(200), false);
  const rpc = createMcpToolCallRecorder();
  rpc.observe({ error_reason: 'in_flight' });
  rpc.recordRpcResponse({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32602 } } });
  assert.equal('error_reason' in rpc.fields(200), false);
  const internal = createMcpToolCallRecorder();
  internal.observe({ error_reason: 'in_flight' });
  internal.recordInternalError();
  assert.equal('error_reason' in internal.fields(200), false);
  const refused = createMcpToolCallRecorder();
  refused.observe({ error_reason: 'in_flight' });
  assert.equal('error_reason' in refused.fields(429), false);
  const shed = createMcpToolCallRecorder();
  shed.observe({ error_reason: 'in_flight' });
  shed.recordCallerLimitRefusal({ status: 503 });
  assert.equal('error_reason' in shed.fields(503), false);
});

test('later observations of the same field win (the surface reports cache state, then the adapter the count)', () => {
  const r = createMcpToolCallRecorder();
  r.observe({ cache_hit: false });
  r.observe({ result_count: 0 });
  r.observe({ result_count: 2 });
  r.recordRpcResponse(okOut({}));
  assert.equal(r.fields(200).result_count, 2);
  assert.equal(r.fields(200).cache_hit, false);
});

test('a throwing input never escapes the recorder', () => {
  const r = createMcpToolCallRecorder();
  const hostile = {};
  Object.defineProperty(hostile, 'result_count', { enumerable: true, get() { throw new Error('getter'); } });
  r.observe(hostile);
  r.observe(null);
  r.recordRpcResponse(null);
  r.recordRpcResponse({ body: 'not an object' });
  assert.equal(r.fields(200).outcome, 'unknown');
});

test('tier: public door, configured service key, any other resolved caller, nobody', () => {
  assert.equal(mcpCallerTier({ invokeAuth: { auth_mode: 'api_key' } }, 'public_mcp'), 'public');
  assert.equal(
    mcpCallerTier({ invokeAuth: { auth_mode: 'api_key', introspect_auth_source: 'configured_service_key' } }, 'mcp'),
    'first_party',
  );
  assert.equal(mcpCallerTier({ invokeAuth: { auth_mode: 'api_key', introspect_auth_source: 'api_keys' } }, 'mcp'), 'authenticated');
  assert.equal(mcpCallerTier({ invokeAuth: { auth_mode: 'mcp_oauth' } }, 'ucp_mcp'), 'authenticated');
  assert.equal(mcpCallerTier({}, 'mcp'), 'unauthenticated');
  assert.equal(mcpCallerTier(undefined, 'mcp'), 'unauthenticated');
});

test('error_class: PARTNER_ASSERTION_REJECTED is non-retriable but ours, so the error-rate alert counts it', () => {
  // FIX_PLAN O-04: the backend refused the gateway's own signed partner assertion. The caller cannot fix that.
  const refused = createMcpToolCallRecorder();
  refused.observe({ error_code: 'PARTNER_ASSERTION_REJECTED', error_retriable: false });
  refused.recordRpcResponse(okOut({ isError: true }));
  assert.equal(refused.fields(200).error_code, 'PARTNER_ASSERTION_REJECTED');
  assert.equal(refused.fields(200).error_class, 'server');
});

test('a kept refused partner assertion, answered as the kernel\'s unknown outcome, still counts as a server fault and is named on the line', async () => {
  const { describeToolError } = await import('../mcp-server/src/toolCallOutcome.js');
  const { kernelOutcomeUnknown } = await import('../safety-kernel/src/errors.js');
  const kept = kernelOutcomeUnknown('order_create_outcome_unknown', null, { answered: 'refused', upstreamCode: 'PARTNER_ASSERTION_REJECTED' });
  assert.deepEqual(describeToolError(kept), { upstream_refusal_code: 'PARTNER_ASSERTION_REJECTED' });
  const r = createMcpToolCallRecorder();
  r.observe({ error_code: 'CHECKOUT_OUTCOME_UNKNOWN', error_retriable: false, ...describeToolError(kept) });
  r.recordRpcResponse(okOut({ isError: true, content: [] }));
  assert.deepEqual(r.fields(200), { outcome: 'tool_error', is_error: true, error_code: 'CHECKOUT_OUTCOME_UNKNOWN', error_class: 'server', upstream_refusal_code: 'PARTNER_ASSERTION_REJECTED', degraded: false });
  // Any other refusal an unknown outcome was made from is not ours to alert on: the caller's class, nothing named.
  const named = kernelOutcomeUnknown('order_create_outcome_unknown', null, { answered: 'refused', upstreamCode: 'MERCHANT_NOT_ACCEPTING_ORDERS' });
  const o = createMcpToolCallRecorder();
  o.observe({ error_code: 'CHECKOUT_OUTCOME_UNKNOWN', error_retriable: false, ...describeToolError(named) });
  o.recordRpcResponse(okOut({ isError: true, content: [] }));
  assert.deepEqual([o.fields(200).error_class, 'upstream_refusal_code' in o.fields(200)], ['client', false]);
  // A plain unknown outcome names nothing.
  assert.deepEqual(describeToolError(kernelOutcomeUnknown('order_create_outcome_unknown', null)), {});
});
