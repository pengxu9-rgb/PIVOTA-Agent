'use strict';

// The door harnesses' servers are on 127.0.0.1 and nothing wider (tests/_support/loopbackServer.cjs says why), and
// another process on the same port cannot answer for them.
//
// COVERED: the seven harnesses below and the files that send through them. NOT COVERED: every other file that calls
// supertest(app); on macOS those can still be answered by another process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { holdLoopbackPort, loopbackPort, requestTo, serverFor } = require('./_support/loopbackServer.cjs');

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const HARNESSES = ['getOffersEmptyReasonDoor', 'getProductDoorsChild', 'invokeAliasParityChild', 'partnerDoorChainChild',
  'priceLogDoors', 'priceTiersDoorsChild', 'reviewFetchCredentialChild'].map((n) => `_support/${n}.cjs`);
// Every test file that requires one of them in its own process and sends requests itself.
const SENDERS = fs.readdirSync(__dirname).filter((f) => f.endsWith('.node.test.cjs') && f !== path.basename(__filename)
  && /require\('\.\/_support\/(?:priceLogDoors|getOffersEmptyReasonDoor)\.cjs'\)/.test(read(f)));
const code = (text) => text.split('\n').filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join('\n');

test('the files that send through a harness are the ones this covers', () => {
  assert.deepEqual(SENDERS.sort(), [
    'get_offers_empty_reason_mcp_door.node.test.cjs',
    'get_offers_empty_reason_off_mcp_door.node.test.cjs',
    'mcp_market_reads_refuse_non_string.node.test.cjs',
    'price_cache_golden.node.test.cjs',
    'price_verification_log_cache.node.test.cjs',
    'price_verification_log_fixture.node.test.cjs',
    'price_verification_log_golden.node.test.cjs',
    'recall_ucp_projection.node.test.cjs',
    'recommend_services_mcp.node.test.cjs',
    'recommendation_price_tiers_door_cache.node.test.cjs',
    'search_overdue_read_doors.node.test.cjs',
    'search_sent_falsy_market_door.node.test.cjs',
    'shopify_global_catalog_failed_search_doors.node.test.cjs',
    'shopify_global_catalog_lane_doors.node.test.cjs',
    'shopify_global_catalog_serve_doors.node.test.cjs',
  ]);
});

for (const file of [...HARNESSES, ...SENDERS]) {
  test(`${file}: no request goes to a bare app, and no server is on a fixed port or a wide address`, () => {
    const text = code(read(file));
    // A URL on an address this file bound is fine; an app (or anything else) is what makes supertest listen.
    const bare = [...text.matchAll(/supertest(?:'\))?\(([^)]*)\)/g)].map((m) => m[1]).filter((a) => a !== 'baseUrl' && !a.startsWith("'"));
    assert.deepEqual(bare, []);
    for (const m of text.matchAll(/\.listen\(([^)]*)\)/g)) assert.equal(m[1], "0, '127.0.0.1'", m[0]);
    assert.doesNotMatch(text, /createPriceLogDoors\([^)]*\bport\b/);
  });
}

for (const file of ['_support/priceLogDoors.cjs', '_support/partnerDoorChainChild.cjs']) {
  // An interceptor on LOOPBACK answers the gateway's own loopback calls. A test request on that same port would be
  // answered by it too, instead of by the app.
  test(`${file}: a test's requests do not go to PORT's server`, () => {
    const text = code(read(file));
    assert.match(text, /const server = serverFor\(app\);/);
    assert.match(text, /const \{ server: loopbackServer, port \} = held|const \{ server: loopbackServer, port \} = holdLoopbackPort\(\)/);
    assert.doesNotMatch(text, /requestTo\(loopbackServer\)/);
  });
}

test('a held server is on 127.0.0.1 and a port the kernel chose, at once, with no tick', () => {
  const a = holdLoopbackPort();
  const b = holdLoopbackPort();
  for (const { server, port } of [a, b]) {
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(server.address().port, port);
    assert.ok(port >= 1024, String(port));
    server.close();
  }
  assert.notEqual(a.port, b.port);
});

test('a request is refused on a server that is not listening, or is on a wider address', async () => {
  assert.throws(() => requestTo(http.createServer()), /not listening/);
  assert.throws(() => requestTo((req, res) => res.end()), /not listening/);
  for (const host of ['::', '0.0.0.0']) {
    const wide = http.createServer();
    const up = await new Promise((resolve) => { wide.once('error', () => resolve(false)); wide.listen(0, host, () => resolve(true)); });
    if (!up && host === '::') continue; // no IPv6 on this machine
    try {
      assert.throws(() => requestTo(wide), /bound to 127\.0\.0\.1/);
    } finally {
      await new Promise((resolve) => wide.close(resolve));
    }
  }
});

test('serverFor gives one app one server, and supertest opens no other', async () => {
  const app = (req, res) => res.end(String(req.socket.localPort));
  const server = serverFor(app);
  assert.equal(serverFor(app), server);
  for (let i = 0; i < 3; i += 1) {
    const res = await requestTo(serverFor(app)).get('/');
    assert.equal(res.text, String(loopbackPort(server)));
  }
  server.close();
});

/** Another process that tries to hold host:port and answers 'stranger'. Resolves with its outcome and a stop. */
function stranger(host, port) {
  const source = `const s=require('http').createServer((q,r)=>r.end('stranger'));
    s.on('error',e=>{console.log(e.code);process.exit(0)});
    s.listen(${port},'${host}',()=>console.log('listening '+s.address().port));`;
  const child = spawn(process.execPath, ['-e', source], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => child.stdout.once('data', (d) => resolve({
    said: String(d).trim(),
    stop: () => new Promise((done) => { child.once('exit', done); if (!child.kill()) done(); }),
  })));
}

test('no other process can take a held address, and one on every address does not get its requests', async () => {
  const { server, port } = holdLoopbackPort();
  server.on('request', (req, res) => res.end('ours'));
  for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
    const other = await stranger(host, port);
    try {
      if (host === '127.0.0.1') assert.equal(other.said, 'EADDRINUSE');
      for (let i = 0; i < 5; i += 1) assert.equal((await requestTo(server).get('/')).text, 'ours', `${host}: ${other.said}`);
    } finally {
      if (other.said !== 'EADDRINUSE') await other.stop();
    }
  }
  server.close();
});

// What the binding is for. If this stops reproducing, the platform no longer lets a stranger in.
test('the defect: a server on every address loses its 127.0.0.1 requests to a process on 127.0.0.1:<its port>', {
  skip: process.platform === 'darwin' ? false : 'macOS only: this platform refuses the second bind, so there is nothing to show',
}, async () => {
  const other = await stranger('127.0.0.1', 0);
  const port = Number(other.said.split(' ')[1]);
  const ours = http.createServer((req, res) => res.end('ours'));
  try {
    await new Promise((resolve, reject) => { ours.once('error', reject); ours.listen(port, resolve); });
    assert.equal((await require('supertest')(`http://127.0.0.1:${port}`).get('/')).text, 'stranger');
  } finally {
    await new Promise((resolve) => ours.close(resolve));
    await other.stop();
  }
});
