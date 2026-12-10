'use strict';

// THE RECALL TEST'S DOOR INPUT (src/services/liveLane/evalExpectScope.js; Phase A, owner 2026-12-09).
// Pinned:
//   - the header is taken off the request (headers and rawHeaders), honoured or not;
//   - it is honoured only when EVERY leg holds (switch on, project pivota-staging, PIVOTA_ENV staging, the /mcp door,
//     a listed agent); each leg alone refuses; a prod-shaped env refuses;
//   - an oversized, undecodable or wrongly shaped header is ignored and counted, never a value;
//   - the set is held in its own store, copied out, and nowhere else;
//   - v2 adds a shade (2026-12-10): canonical, refused as `bad_shade` when not that shape, held with the set and never
//     without it;
//   - over the real /mcp door: nothing the gateway sends on (introspection, the backend) carries the header.
// Every host is invented.

const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const nock = require('nock');

const scopeModule = require('../src/services/liveLane/evalExpectScope');
const { takeEvalHeader, evalExpectFor, evalInputFor, runWithEvalExpect, currentEvalExpect, currentEvalShade, createRefusalCounter, gateRefusal, HEADER } = scopeModule;

const ALPHA = 'zq-alpha.invalid';
const AGENT = 'agent_zq_eval';
const STAGING = Object.freeze({
  LIVE_LANE_EVAL_EXPECT: 'on', GOOGLE_CLOUD_PROJECT: 'pivota-staging', PIVOTA_ENV: 'staging', LIVE_LANE_EVAL_AGENT_IDS: `agent_other, ${AGENT}`,
});
const headerOf = (doc) => Buffer.from(JSON.stringify(doc)).toString('base64url');
const GOOD = headerOf({ v: 1, sellers: [ALPHA, 'https://www.zq-beta.invalid/products/x'] });
const counted = () => { const seen = []; return { seen, note: (reason) => seen.push(reason) }; };
const forCall = (raw, over = {}) => {
  const c = counted();
  const set = evalExpectFor(raw, { env: STAGING, door: 'mcp', agentId: AGENT, noteRefusal: c.note, ...over });
  return { set, refusals: c.seen };
};

test('take: the header comes off headers and rawHeaders (every copy); absent leaves the request as it was', () => {
  const req = { headers: { [HEADER]: GOOD, accept: 'x' }, rawHeaders: ['Accept', 'x', 'X-Pivota-Live-Eval', GOOD, 'x-pivota-live-eval', 'second'] };
  assert.equal(takeEvalHeader(req), GOOD);
  assert.deepEqual(req.headers, { accept: 'x' });
  assert.deepEqual(req.rawHeaders, ['Accept', 'x']);
  const plain = { headers: { accept: 'x' }, rawHeaders: ['Accept', 'x'] };
  assert.equal(takeEvalHeader(plain), null);
  assert.deepEqual(plain, { headers: { accept: 'x' }, rawHeaders: ['Accept', 'x'] });
  assert.equal(takeEvalHeader(null), null);
  assert.equal(takeEvalHeader({}), null);
});

test('gate: every leg holds -> the canonical set', () => {
  const { set, refusals } = forCall(GOOD);
  assert.deepEqual([...set].sort(), [ALPHA, 'zq-beta.invalid']);
  assert.deepEqual(refusals, []);
});

for (const [name, over, reason] of [
  ['switch unset', { env: { ...STAGING, LIVE_LANE_EVAL_EXPECT: undefined } }, 'switch_off'],
  ['switch a typo', { env: { ...STAGING, LIVE_LANE_EVAL_EXPECT: 'yes' } }, 'switch_off'],
  ['another project', { env: { ...STAGING, GOOGLE_CLOUD_PROJECT: 'project-zq0123456789' } }, 'not_staging_project'],
  ['no project', { env: { ...STAGING, GOOGLE_CLOUD_PROJECT: undefined } }, 'not_staging_project'],
  ['a project that only contains staging', { env: { ...STAGING, GOOGLE_CLOUD_PROJECT: 'pivota-staging-2' } }, 'not_staging_project'],
  ['PIVOTA_ENV production', { env: { ...STAGING, PIVOTA_ENV: 'production' } }, 'not_staging_env'],
  ['PIVOTA_ENV unset', { env: { ...STAGING, PIVOTA_ENV: undefined } }, 'not_staging_env'],
  ['the /ucp/mcp door', { door: 'ucp' }, 'not_mcp_door'],
  ['no door', { door: undefined }, 'not_mcp_door'],
  ['an agent not listed', { agentId: 'agent_zq_partner' }, 'agent_not_listed'],
  ['no agent', { agentId: null }, 'agent_not_listed'],
  ['an empty agent list', { env: { ...STAGING, LIVE_LANE_EVAL_AGENT_IDS: '' } }, 'agent_not_listed'],
]) {
  test(`gate: ${name} alone refuses (${reason}), counted, no set`, () => {
    const { set, refusals } = forCall(GOOD, over);
    assert.equal(set, null);
    assert.deepEqual(refusals, [reason]);
  });
}

test('gate: a prod-shaped env (opaque project id, PIVOTA_ENV production) refuses even with the switch and the agent', () => {
  const env = { LIVE_LANE_EVAL_EXPECT: 'on', GOOGLE_CLOUD_PROJECT: 'project-zq0123456789', PIVOTA_ENV: 'production', LIVE_LANE_EVAL_AGENT_IDS: AGENT };
  assert.equal(gateRefusal({ env, door: 'mcp', agentId: AGENT }), 'not_staging_project');
  assert.equal(forCall(GOOD, { env }).set, null);
});

for (const [name, raw, reason] of [
  ['empty', '', 'empty'],
  ['oversized', 'A'.repeat(2049), 'too_long'],
  ['not base64url', `${GOOD}==`, 'not_base64url'],
  ['not JSON', Buffer.from('not json').toString('base64url'), 'not_json'],
  ['another version', headerOf({ v: 3, sellers: [ALPHA], shade: 'Zq Rose' }), 'bad_shape'],
  ['v1 naming a shade', headerOf({ v: 1, sellers: [ALPHA], shade: 'Zq Rose' }), 'bad_shape'],
  ['v2 without a shade', headerOf({ v: 2, sellers: [ALPHA] }), 'bad_shade'],
  ['v2 with an empty shade', headerOf({ v: 2, sellers: [ALPHA], shade: '  ' }), 'bad_shade'],
  ['v2 with a shade too long', headerOf({ v: 2, sellers: [ALPHA], shade: 'z'.repeat(65) }), 'bad_shade'],
  ['v2 with a shade holding a link', headerOf({ v: 2, sellers: [ALPHA], shade: 'https://zq-alpha.invalid/x' }), 'bad_shade'],
  ['v2 with a shade not text', headerOf({ v: 2, sellers: [ALPHA], shade: 5 }), 'bad_shade'],
  ['sellers not a list', headerOf({ v: 1, sellers: ALPHA }), 'bad_shape'],
  ['a list', headerOf([ALPHA]), 'bad_shape'],
  ['no usable seller', headerOf({ v: 1, sellers: ['not a host', 42, 'localhost'] }), 'no_usable_seller'],
  ['more than ten sellers', headerOf({ v: 1, sellers: Array.from({ length: 11 }, (_, i) => `zq-s${i}.invalid`) }), 'no_usable_seller'],
  ['an empty list', headerOf({ v: 1, sellers: [] }), 'empty'],
]) {
  test(`header: ${name} is ignored and counted (${reason})`, () => {
    const { set, refusals } = forCall(raw);
    assert.equal(set, null);
    assert.deepEqual(refusals, [reason]);
  });
}

test('header: a usable list with a bad entry keeps the good ones and counts the drop', () => {
  const { set, refusals } = forCall(headerOf({ v: 1, sellers: [ALPHA, 'not a host'] }));
  assert.deepEqual([...set], [ALPHA]);
  assert.deepEqual(refusals, ['seller_dropped']);
});

test('shade: v2 gives the set and the shade as compared (NFKC, lower case, marks to spaces); v1 gives no shade', () => {
  const c = counted();
  const two = evalInputFor(headerOf({ v: 2, sellers: [ALPHA], shade: ' Fenty  Glow™ ' }), { env: STAGING, door: 'mcp', agentId: AGENT, noteRefusal: c.note });
  assert.deepEqual([...two.set], [ALPHA]);
  assert.equal(two.shade, 'fenty glow');
  const one = evalInputFor(GOOD, { env: STAGING, door: 'mcp', agentId: AGENT, noteRefusal: c.note });
  assert.equal(one.shade, null);
  assert.equal(one.set.size, 2);
  assert.deepEqual(c.seen, []);
  // evalExpectFor is evalInputFor's set, for both.
  assert.deepEqual([...forCall(headerOf({ v: 2, sellers: [ALPHA], shade: 'Zq Rose' })).set], [ALPHA]);
});

test('shade: refused with the set when any gate leg fails, and never without a set', () => {
  const raw = headerOf({ v: 2, sellers: [ALPHA], shade: 'Zq Rose' });
  const c = counted();
  assert.deepEqual(evalInputFor(raw, { env: { ...STAGING, PIVOTA_ENV: 'production' }, door: 'mcp', agentId: AGENT, noteRefusal: c.note }), { set: null, shade: null });
  assert.deepEqual(evalInputFor(headerOf({ v: 2, sellers: ['not a host'], shade: 'Zq Rose' }), { env: STAGING, door: 'mcp', agentId: AGENT, noteRefusal: c.note }), { set: null, shade: null });
  assert.deepEqual(c.seen, ['not_staging_env', 'no_usable_seller']);
});

test('shade scope: read inside its run only; no set, no shade', async () => {
  assert.equal(currentEvalShade(), null);
  await runWithEvalExpect(new Set([ALPHA]), async () => {
    await new Promise((r) => setImmediate(r));
    assert.equal(currentEvalShade(), 'zq rose');
    assert.deepEqual([...currentEvalExpect()], [ALPHA]);
  }, 'zq rose');
  await runWithEvalExpect(null, async () => { assert.equal(currentEvalShade(), null); }, 'zq rose');
  await runWithEvalExpect(new Set([ALPHA]), async () => { assert.equal(currentEvalShade(), null); });
  assert.equal(currentEvalShade(), null);
});

test('no header: nothing counted, no set, whatever the gate', () => {
  assert.deepEqual(forCall(null), { set: null, refusals: [] });
  assert.deepEqual(forCall(null, { env: {} }), { set: null, refusals: [] });
});

test('refusal counts: logged at most once a minute, counts and codes only', () => {
  let t = 1_000_000;
  const lines = [];
  const log = { info: (fields) => lines.push(fields) };
  const note = createRefusalCounter({ now: () => t });
  note('switch_off', log);
  note('switch_off', log);
  t += 30_000;
  note('too_long', log);
  t += 31_000;
  note('switch_off', log);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { event: 'get_offers_live_lane_eval_refusals', since_ms: null, switch_off: 1 });
  assert.deepEqual(lines[1], { event: 'get_offers_live_lane_eval_refusals', since_ms: 61_000, switch_off: 2, too_long: 1 });
});

test('scope: the set is read inside its run only, as a copy no reader can change', async () => {
  assert.equal(currentEvalExpect(), null);
  const set = new Set([ALPHA]);
  await runWithEvalExpect(set, async () => {
    await new Promise((r) => setImmediate(r));
    const got = currentEvalExpect();
    assert.deepEqual([...got], [ALPHA]);
    got.add('zq-other.invalid');
    assert.deepEqual([...currentEvalExpect()], [ALPHA]);
  });
  set.add('zq-later.invalid');
  assert.equal(currentEvalExpect(), null);
  await runWithEvalExpect(null, async () => assert.equal(currentEvalExpect(), null));
});

test('tree scan: only the MCP handler takes the header, and only the live lane reads the set', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(c|m)?js$/.test(e.name)) files.push(p);
    }
  };
  for (const d of ['src', 'mcp-server/src']) walk(path.join(root, d));
  const namers = (re) => files.filter((f) => re.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(root, f)).sort();
  assert.deepEqual(namers(/\btakeEvalHeader\b/), ['src/server.js', 'src/services/liveLane/evalExpectScope.js']);
  assert.deepEqual(namers(/\bcurrentEvalExpect\b/), ['src/server.js', 'src/services/liveLane/evalExpectScope.js']);
  assert.deepEqual(namers(/\bcurrentEvalShade\b/), ['src/server.js', 'src/services/liveLane/evalExpectScope.js']);
  assert.deepEqual(namers(/x-pivota-live-eval/i), ['src/services/liveLane/evalExpectScope.js']);
  const src = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  const start = src.indexOf('async function serveCommerceMcpJsonRpc(');
  const head = src.slice(start, start + 800);
  assert.match(head, /req\.mcpGatewayRequestId = randomUUID\(\);\n\s*\/\/ FIRST: [^\n]*\n\s*const liveLaneEvalHeader = liveLaneEvalScope\.takeEvalHeader\(req\);/);
});

// ── over the real /mcp door ─────────────────────────────────────────────────────────────────────────────────

const ORIGINAL_ENV = { ...process.env };
const BACKEND = 'http://backend.eval-door.test';
const INTROSPECT_BASE = 'https://auth.eval-door.test';
const INTROSPECT_PATH = '/agent/internal/auth/introspect';
const KEY = `ak_live_${'d'.repeat(64)}`;

function serverEnv() {
  Object.assign(process.env, {
    NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AURORA_CHAT_RESPONSE_FORMAT: 'legacy', AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false',
    AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', PIVOTA_API_KEY: 'gateway-service-key-eval', PIVOTA_API_BASE: BACKEND,
    CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
    AGENT_AUTH_INTROSPECT_URL: `${INTROSPECT_BASE}${INTROSPECT_PATH}`, AGENT_AUTH_INTROSPECT_INTERNAL_KEY: 'internal_test_key',
    AGENT_AUTH_INTROSPECT_TIMEOUT_MS: '1200', INVOKE_AUTH_BYPASS_IN_TEST: '0', ...STAGING,
  });
  for (const k of ['MCP_OAUTH_ENABLED', 'PUBLIC_READ_MCP_ENABLED', 'DATABASE_URL']) delete process.env[k];
}

test('over the real /mcp door: get_offers runs the lane with the set; nothing sent on carries the header', async (t) => {
  serverEnv();
  Object.assign(process.env, { LIVE_LANE_SERVE: 'shadow', LIVE_LANE_SHADOW_STAGES: 'full', LIVE_LANE_SAMPLE: '1' });
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
  t.after(() => { nock.cleanAll(); process.env = { ...ORIGINAL_ENV }; });
  const sent = [];
  nock(INTROSPECT_BASE).persist().post(INTROSPECT_PATH).reply(function reply() {
    sent.push({ to: 'introspect', headers: this.req.headers });
    return [200, { valid: true, agent_id: AGENT, is_active: true, auth_source: 'api_keys' }];
  });
  // offers.resolve answers one USD offer; every other backend call is seen and answered 404.
  nock(BACKEND).persist().post('/agent/shop/v1/invoke', (body) => body && body.operation === 'offers.resolve').reply(function reply() {
    sent.push({ to: 'backend:offers.resolve', headers: this.req.headers });
    return [200, { status: 'success', offers: [{ merchant_id: 'ext_seed_us', merchant_name: 'Zq Store', price: 24, currency: 'USD',
      availability: 'in_stock', in_stock: true, url: 'https://zq-store.invalid/products/zq-serum',
      source: { title: 'Zqbrand Hydra Serum 30 ml', brand: 'Zqbrand', variant_id: '1001' } }] }];
  });
  for (const method of ['get', 'post']) {
    nock(BACKEND).persist()[method](/.*/).reply(function reply(uri) {
      sent.push({ to: `backend:${uri.split('?')[0]}`, headers: this.req.headers });
      return [404, { detail: 'not found' }];
    });
  }
  // What the handler handed the scope, and what the lane's five stages were handed and logged.
  const handed = [];
  const handedShades = [];
  const realRun = scopeModule.runWithEvalExpect;
  scopeModule.runWithEvalExpect = (set, fn, shade) => { handed.push(set ? [...set] : null); handedShades.push(shade === undefined ? null : shade); return realRun(set, fn, shade); };
  const shadow = require('../src/services/liveLane/getOffersLiveShadow');
  const realStages = shadow.runShadowStages;
  const lanes = [];
  shadow.runShadowStages = async (deps, input) => {
    const fields = await realStages(deps, input);
    lanes.push({ expect: input && input.evalExpect ? [...input.evalExpect] : null, shade: input ? input.evalShade : undefined, eval: fields.eval, outcome: fields.outcome });
    return fields;
  };
  t.after(() => { scopeModule.runWithEvalExpect = realRun; shadow.runShadowStages = realStages; });

  const app = require('../src/server');
  // A v1 header (sellers only), then a v2 one (sellers and a shade, THE SHADE in evalExpect.js).
  const SHADED = headerOf({ v: 2, sellers: [ALPHA, 'https://www.zq-beta.invalid/products/x'], shade: 'Zq Rose' });
  const call = async (header, want) => {
    const res = await supertest(app)
      .post('/mcp')
      .set('X-Agent-API-Key', KEY)
      .set('X-Pivota-Live-Eval', header)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_offers', arguments: { merchant_id: 'ext_seed_us', product_id: 'p_zq_seed', market: 'US' } } });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.result && !res.body.result.isError, JSON.stringify(res.body).slice(0, 400));
    for (let i = 0; i < 200 && lanes.length < want; i += 1) await new Promise((r) => setTimeout(r, 10));
  };
  await call(GOOD, 1);
  await call(SHADED, 2);

  assert.deepEqual(handed, [[ALPHA, 'zq-beta.invalid'], [ALPHA, 'zq-beta.invalid']], 'the gate honoured both headers');
  assert.deepEqual(handedShades, [null, 'zq rose'], 'the handler handed the scope the shade, canonical, from v2 only');
  assert.equal(lanes.length, 2, 'the live lane ran once per call');
  assert.equal(lanes[0].shade, null, 'v1: the five stages were handed no shade');
  assert.equal(lanes[1].shade, 'zq rose', 'v2: the five stages were handed the shade');
  assert.equal('shade' in (lanes[0].eval || {}), false, 'v1: the line is as before');
  assert.ok(lanes[1].eval && 'shade' in lanes[1].eval && 'accepted_sellers' in lanes[1].eval, `v2: ${JSON.stringify(lanes[1])}`);
  for (const s of sent) assert.equal(JSON.stringify(s.headers).includes(SHADED), false, `${s.to} was sent the v2 value`);
  lanes.splice(1);
  assert.ok(sent.some((s) => s.to === 'backend:offers.resolve'), 'the call reached the backend');
  assert.deepEqual(lanes[0].expect.sort(), [ALPHA, 'zq-beta.invalid'], 'the lane was handed the set');
  assert.equal(lanes[0].eval && lanes[0].eval.expected, 2, `the eval code is on the shadow line: ${JSON.stringify(lanes[0])}`);
  for (const s of sent) {
    const names = Object.keys(s.headers).map((h) => h.toLowerCase());
    assert.equal(names.includes(HEADER), false, `${s.to} was sent the header`);
    assert.equal(JSON.stringify(s.headers).includes(GOOD), false, `${s.to} was sent its value`);
  }
});
