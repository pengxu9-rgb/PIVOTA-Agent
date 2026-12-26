'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { observePilotResponse } = require('../src/observability/urlPilotLifecycle');

const version = '2025-06-18';
const read = 'read_storefront_product';
const frame = (result, id = 0) => ({ status: 200, body: { id, jsonrpc: '2.0', result } });
const reply = frame({ content: [{ type: 'text', text: 'private response' }] });

function fixture({ method = 'tools/call', tool = read, profile, headers, logger, request } = {}) {
  const messages = [];
  const req = {
    mcpGatewayRequestId: randomUUID(), headers: { 'mcp-protocol-version': version, ...headers },
    body: { id: 0, method, params: { name: tool, arguments: { value: 'private input' } } }, ...request,
  };
  const res = Object.assign(new EventEmitter(), {
    statusCode: method === 'notifications/initialized' ? 202 : 200,
    getHeader: () => 'private, no-store',
  });
  const record = observePilotResponse(req, res, {
    isolated: true, checkout: true, pilot: true, urlPilot: true, mode: 'url_pilot', platform: 'custom',
    agent: 'private agent', ...profile,
  }, logger || { info: data => messages.push(data) });
  const send = out => {
    record?.(out);
    assert.equal(messages.length, 0);
    res.emit('finish');
    return messages[0];
  };
  return { record, messages, res, send };
}

test('a committed 200 still requires the canonical RPC response, including after an exception', () => {
  const f = fixture();
  f.record(reply);
  assert.equal(f.send(null).response_ok, false);
  const bad = [null, {}, { status: 202, body: null }, frame([], 0), frame(reply.body.result, 'wrong-id'),
    { ...reply, body: { ...reply.body, error: {} } }, frame({ ...reply.body.result, isError: true }),
    ...[[], [null], [{}], [{ type:'text', text:'' }], [{ type:'data', text:'x' }], [{}, {}]]
      .map(content => frame({ content }))];
  for (const value of bad) assert.equal(fixture().send(value).response_ok, false);
  const recent = fixture();
  recent.res.statusCode = 503;
  assert.equal(recent.send(reply).response_ok, false);
  const pending = fixture();
  pending.res.emit('finish');
  assert.equal(pending.messages[0].response_ok, false);
});

test('initialization uses the returned version and later RPCs never inherit it from another request', () => {
  const a = fixture({ method:'initialize' });
  const b = fixture({ headers: { 'mcp-protocol-version': undefined } });
  const c = fixture({ headers: { 'mcp-protocol-version': 'private header' } });
  assert.equal(a.send(frame({ protocolVersion:'2025-11-25' })).protocol_version, '2025-11-25');
  assert.equal(b.send(reply).protocol_version, null);
  assert.equal(c.send(reply).protocol_version, null);
  const unsupported = fixture({ method:'initialize' }).send(frame({ protocolVersion:'private version' }));
  assert.equal(unsupported.response_ok, false);
  assert.equal(unsupported.protocol_version, null);
});

test('notification is empty and 202, inventory must include all four unique tool names', () => {
  const notification = { method:'notifications/initialized' };
  assert.equal(fixture(notification).send({ status:202, body:null }).response_ok, true);
  assert.equal(fixture(notification).send({ status:202, body:{} }).response_ok, false);
  assert.equal(fixture(notification).send({ status:200, body:null }).response_ok, false);
  for (const names of [['get_order'], [read, read, 'prepare_purchase', 'start_purchase']]) {
    assert.equal(fixture({ method:'tools/list' }).send(frame({ tools:names.map(name => ({ name })) })).response_ok, false);
  }
});

test('only isolated eligible sessions and qualification steps register an observer', () => {
  for (const options of [
    { method:'ping' }, { method:'private method' }, { tool:'private name' }, { tool:'get_order' }, { tool:'start_purchase' },
    { request:{ syntheticCaller:{} } }, { request:{ mcpGatewayRequestId:'private value' } },
    ...[{ platform:'private host' }, { mode:'pilot_open' }, { checkout:false }, { isolated:false },
      { pilot:false }, { urlPilot:false }].map(profile => ({ profile })),
  ]) {
    const f = fixture(options);
    assert.equal(f.record, undefined);
    assert.equal(f.res.listenerCount('finish'), 0);
  }
});

test('records final cache control once, never logs payloads and does not treat disconnect as finish', () => {
  const gone = fixture();
  gone.record(reply);
  gone.res.emit('close');
  assert.equal(gone.messages.length, 0);
  const f = fixture();
  f.res.getHeader = () => 'public, private, no-store';
  const line = f.send(reply);
  assert.equal(line.private_no_store, false);
  assert.equal(line.response_ok, true);
  assert.equal(JSON.stringify(line).includes('private '), false);
  f.res.emit('finish');
  assert.equal(f.messages.length, 1);
});

test('broken instrumentation cannot interrupt a normal response', () => {
  const f = fixture({ logger:{ info:() => { throw new Error('log unavailable'); } } });
  assert.doesNotThrow(() => f.send(reply));
  const g = fixture();
  g.res.getHeader = () => { throw new Error('no headers'); };
  assert.doesNotThrow(() => g.send(reply));
  const h = fixture();
  assert.equal(h.send({ get status() { throw new Error('bad adapter'); } }).response_ok, false);
});
