'use strict';

// The gateway's client for the merchant door relay (src/services/doorRelay/relayFetch.js). What is pinned:
//   - the Google ID token rides ONLY on the relay hop's Authorization; the merchant's headers (a merchant bearer
//     included) ride inside the JSON body, in order;
//   - a relay refusal comes back as an Error with the SAME code the gateway's own transport would have thrown;
//   - an AbortSignal aborts the hop; the relay's time cap reads as AbortError (a timeout to every caller);
//   - a Response is rebuilt for 200, 204 and 302 (null-body statuses as toFetchResponse handles them), and a 3xx under
//     `redirect: 'error'` is the transport's PIVOTA_REDIRECT_REFUSED;
//   - the default ID token provider asks the metadata server with Metadata-Flavor and caches until near expiry.
// The hop and the metadata server are injected fakes; nothing leaves the process.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');

// KEEP THE EVENT LOOP UP FOR THIS FILE. relayFetch unrefs its timers on purpose, so they never hold a process open.
// A test whose only pending work is such a timer (the hop timeout with a hop that never answers) has nothing keeping
// the loop alive. Node 20's test runner, which CI uses, then ends the file with "Promise resolution is still pending
// but the event loop has already resolved" and cancels every test after it. Node 22+ keeps the loop up itself, so a
// local run passed. One ref'd interval stands in for the open socket a real hop would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));

const {
  createRelayFetch,
  createMetadataIdTokenProvider,
  validRelayOrigin,
  merchantDoorRelayMode,
  MAX_MERCHANT_RESPONSE_BYTES,
  METADATA_IDENTITY_URL,
  RELAY_MAX_TIMEOUT_MS,
} = require('../src/services/doorRelay/relayFetch');
const buyerClient = require('../src/services/ucpBuyerAgentClient');

const RELAY = 'https://door-relay.example';

function fakeHop(answer) {
  const calls = [];
  const hopFetch = async (url, init) => {
    calls.push({ url, init, payload: JSON.parse(init.body) });
    const a = typeof answer === 'function' ? await answer(calls[calls.length - 1]) : answer;
    return new Response(JSON.stringify(a.json), { status: a.status || 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, hopFetch };
}

const okEnvelope = (status, headers = [], body = '') => ({
  json: { status, headers, body_b64: Buffer.from(body).toString('base64') },
});

function jwt(expSeconds) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ aud: RELAY, exp: expSeconds })}.c2ln`;
}

describe('relayFetch', () => {
  test('the ID token goes only on the relay hop; merchant headers (its own bearer too) go inside the body, in order', async () => {
    const { calls, hopFetch } = fakeHop(okEnvelope(200, [['content-type', 'application/json']], '{"ok":true}'));
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async (aud) => `id-token-for-${aud}`, hopFetch });
    const merchantHeaders = {
      'Content-Type': 'application/json',
      'Signature-Input': 'sig1=("@method");created=1;keyid="k"',
      Signature: 'sig1=:AAAA:',
      Authorization: 'Bearer merchant-tier-token',
    };
    const res = await relayFetch('https://merchant.example/api/ucp/mcp', { method: 'POST', headers: merchantHeaders, body: '{"a":1}' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 1);
    const [{ url, init, payload }] = calls;
    assert.equal(url, `${RELAY}/v1/fetch`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, `Bearer id-token-for-${RELAY}`);
    assert.deepEqual(payload.headers, Object.entries(merchantHeaders));
    assert.equal(payload.url, 'https://merchant.example/api/ucp/mcp');
    assert.equal(payload.method, 'POST');
    assert.equal(Buffer.from(payload.body_b64, 'base64').toString(), '{"a":1}');
    assert.equal(JSON.stringify(payload).includes('id-token-for'), false, 'the ID token is not in what the relay forwards');
  });

  test('headers given as a Headers object or as pairs are carried too; a GET carries no body', async () => {
    const { calls, hopFetch } = fakeHop(okEnvelope(200));
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await relayFetch('https://merchant.example/a', { headers: new Headers({ accept: 'application/json' }) });
    await relayFetch('https://merchant.example/b', { headers: [['X-A', '1'], ['X-B', '2']] });
    assert.deepEqual(calls[0].payload.headers, [['accept', 'application/json']]);
    assert.equal(calls[0].payload.method, 'GET');
    assert.equal(calls[0].payload.body_b64, null);
    assert.deepEqual(calls[1].payload.headers, [['X-A', '1'], ['X-B', '2']]);
  });

  for (const code of ['PIVOTA_SSRF_REFUSED', 'PIVOTA_SSRF_LITERAL', 'PIVOTA_SSRF_NAME', 'PIVOTA_SIZE_CAP', 'PIVOTA_UNSUPPORTED_STATUS', 'PIVOTA_RELAY_PORT', 'ECONNRESET']) {
    test(`a relay refusal ${code} comes back as an Error with the same code`, async () => {
      const { hopFetch } = fakeHop({ status: code.startsWith('PIVOTA_SSRF') ? 403 : 502, json: { error_code: code, message: 'refused' } });
      const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
      await assert.rejects(relayFetch('https://merchant.example/x'), (err) => err.code === code && err.name === 'Error');
    });
  }

  test('the relay\'s time cap reads as AbortError (a timeout, not retried by fetchWithPolicy)', async () => {
    const { hopFetch } = fakeHop({ status: 504, json: { error_code: 'PIVOTA_RELAY_TIMEOUT', message: 'slow' } });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await assert.rejects(relayFetch('https://merchant.example/x'), (err) => err.code === 'PIVOTA_RELAY_TIMEOUT' && err.name === 'AbortError');
  });

  test('a Cloud Run refusal with no envelope (401/403/503) is PIVOTA_RELAY_UNAVAILABLE with the hop status', async () => {
    const hopFetch = async () => new Response('Forbidden', { status: 403 });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await assert.rejects(relayFetch('https://merchant.example/x'), (err) => err.code === 'PIVOTA_RELAY_UNAVAILABLE' && err.relayStatus === 403);
  });

  test('an unreachable relay is PIVOTA_RELAY_UNAVAILABLE; an identity failure is PIVOTA_RELAY_IDENTITY', async () => {
    const down = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch: async () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(down('https://merchant.example/x'), { code: 'PIVOTA_RELAY_UNAVAILABLE' });
    let hopped = false;
    const noIdentity = createRelayFetch({
      relayUrl: RELAY,
      idTokenProvider: async () => { throw new Error('metadata down'); },
      hopFetch: async () => { hopped = true; return new Response('{}'); },
    });
    await assert.rejects(noIdentity('https://merchant.example/x'), { code: 'PIVOTA_RELAY_IDENTITY' });
    assert.equal(hopped, false, 'no hop without a token');
  });

  test('an AbortSignal aborts the hop with AbortError; an already-aborted one never hops', async () => {
    let hopSignal = null;
    const hopFetch = (_url, init) => new Promise((_resolve, reject) => {
      hopSignal = init.signal;
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    const ac = new AbortController();
    const pending = relayFetch('https://merchant.example/x', { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await assert.rejects(pending, (err) => err.name === 'AbortError');
    assert.equal(hopSignal.aborted, true);

    let called = false;
    const never = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch: async () => { called = true; } });
    const gone = new AbortController();
    gone.abort();
    await assert.rejects(never('https://merchant.example/x', { signal: gone.signal }), (err) => err.name === 'AbortError');
    assert.equal(called, false);
  });

  test('the hop timeout fires when the relay does not answer', async () => {
    const hopFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch, timeoutMs: 20, hopMarginMs: 0 });
    await assert.rejects(relayFetch('https://merchant.example/x'), (err) => err.code === 'PIVOTA_RELAY_TIMEOUT' && err.name === 'AbortError');
  });

  test('the caller\'s budget goes to the relay as timeout_ms (held to the ceiling); none sends the ceiling', async () => {
    const { calls, hopFetch } = fakeHop(okEnvelope(200));
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await relayFetch('https://merchant.example/a', { timeoutMs: 15000 });
    await relayFetch('https://merchant.example/b', { timeoutMs: 2500.4 });
    await relayFetch('https://merchant.example/c', { timeoutMs: 120000 });
    await relayFetch('https://merchant.example/d');
    assert.deepEqual(calls.map((c) => c.payload.timeout_ms), [15000, 2501, RELAY_MAX_TIMEOUT_MS, RELAY_MAX_TIMEOUT_MS]);
    assert.equal(RELAY_MAX_TIMEOUT_MS, 30000);
    assert.equal(calls.some((c) => 'timeoutMs' in c.payload), false);
  });

  test('the hop waits the budget plus the margin, so the relay\'s own coded timeout arrives first', async () => {
    let fired = 0;
    const hopFetch = (_url, init) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response(JSON.stringify({ error_code: 'PIVOTA_RELAY_TIMEOUT' }), { status: 504 })), 30);
      init.signal.addEventListener('abort', () => { fired += 1; clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); });
    });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch, hopMarginMs: 200 });
    await assert.rejects(relayFetch('https://merchant.example/x', { timeoutMs: 20 }), { code: 'PIVOTA_RELAY_TIMEOUT' });
    assert.equal(fired, 0, 'the hop was not cut before the relay answered');
  });

  test('Response reconstruction: 200 with headers and body, 204 with no body, 302 with Location', async () => {
    const answers = [
      okEnvelope(200, [['content-type', 'application/json'], ['x-request-id', 'r1']], '{"v":2}'),
      okEnvelope(204, [['x-a', 'b']], ''),
      okEnvelope(302, [['location', 'https://merchant.example/next']], '<html>moved</html>'),
    ];
    let i = 0;
    const { hopFetch } = fakeHop(() => answers[i++]);
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    const ok = await relayFetch('https://merchant.example/a');
    assert.equal(ok.status, 200);
    assert.equal(ok.ok, true);
    assert.equal(ok.headers.get('x-request-id'), 'r1');
    assert.equal(await ok.text(), '{"v":2}');
    const empty = await relayFetch('https://merchant.example/b');
    assert.equal(empty.status, 204);
    assert.equal(empty.body, null);
    assert.equal(empty.headers.get('x-a'), 'b');
    const moved = await relayFetch('https://merchant.example/c', { redirect: 'manual' });
    assert.equal(moved.status, 302);
    assert.equal(moved.ok, false);
    assert.equal(moved.headers.get('location'), 'https://merchant.example/next');
  });

  test('a 3xx under redirect:"error" is the transport\'s PIVOTA_REDIRECT_REFUSED; a 1xx is PIVOTA_UNSUPPORTED_STATUS', async () => {
    const { hopFetch } = fakeHop((call) => (call.payload.url.endsWith('/r') ? okEnvelope(307, [['location', 'https://x.example/']]) : okEnvelope(103)));
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await assert.rejects(relayFetch('https://merchant.example/r', { redirect: 'error' }), { code: 'PIVOTA_REDIRECT_REFUSED' });
    await assert.rejects(relayFetch('https://merchant.example/i'), { code: 'PIVOTA_UNSUPPORTED_STATUS' });
  });

  test('a body over the transport cap is refused here too; the cap is the transport\'s own', async () => {
    assert.equal(MAX_MERCHANT_RESPONSE_BYTES, buyerClient.MAX_MERCHANT_RESPONSE_BYTES);
    const { hopFetch } = fakeHop({ json: { status: 200, headers: [], body_b64: Buffer.alloc(MAX_MERCHANT_RESPONSE_BYTES + 1).toString('base64') } });
    const relayFetch = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 't', hopFetch });
    await assert.rejects(relayFetch('https://merchant.example/x'), { code: 'PIVOTA_SIZE_CAP' });
  });

  test('the relay URL must be a bare https origin', () => {
    assert.equal(validRelayOrigin('https://door-relay.example'), RELAY);
    assert.equal(validRelayOrigin('https://door-relay.example/'), RELAY);
    for (const bad of ['', 'http://door-relay.example', 'https://u:p@door-relay.example', 'https://door-relay.example/v1', 'https://door-relay.example/?a=1', 'not a url', undefined]) {
      assert.equal(validRelayOrigin(bad), null, String(bad));
    }
    assert.throws(() => createRelayFetch({ relayUrl: 'http://door-relay.example' }), { code: 'PIVOTA_RELAY_UNCONFIGURED' });
  });

  test('the switch: only "on" is on', () => {
    assert.equal(merchantDoorRelayMode({}), 'off');
    assert.equal(merchantDoorRelayMode({ MERCHANT_DOOR_RELAY: 'off' }), 'off');
    assert.equal(merchantDoorRelayMode({ MERCHANT_DOOR_RELAY: '1' }), 'off');
    assert.equal(merchantDoorRelayMode({ MERCHANT_DOOR_RELAY: ' ON ' }), 'on');
  });
});

describe('metadata ID token provider', () => {
  test('asks the metadata server for the audience with Metadata-Flavor, and caches until near expiry', async () => {
    let t = 1_700_000_000_000;
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(jwt(Math.floor(t / 1000) + 3600), { status: 200 });
    };
    const provider = createMetadataIdTokenProvider({ fetchImpl, now: () => t });
    const first = await provider(RELAY);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(RELAY)}`);
    assert.equal(calls[0].init.headers['Metadata-Flavor'], 'Google');
    assert.equal(calls[0].init.redirect, 'error');
    t += 30 * 60 * 1000;
    assert.equal(await provider(RELAY), first);
    assert.equal(calls.length, 1, 'cached');
    t += 26 * 60 * 1000; // past the refresh point, still usable
    assert.equal(await provider(RELAY), first, 'served at once from cache');
    assert.equal(calls.length, 2, 'a refresh started before expiry');
  });

  test('concurrent callers share one mint; a non-200 or a non-JWT body is PIVOTA_RELAY_IDENTITY', async () => {
    let n = 0;
    const provider = createMetadataIdTokenProvider({
      fetchImpl: async () => { n += 1; await new Promise((r) => setTimeout(r, 5)); return new Response(jwt(Math.floor(Date.now() / 1000) + 3600)); },
    });
    await Promise.all([provider(RELAY), provider(RELAY), provider(RELAY)]);
    assert.equal(n, 1);
    const bad = createMetadataIdTokenProvider({ fetchImpl: async () => new Response('nope', { status: 404 }) });
    await assert.rejects(bad(RELAY), { code: 'PIVOTA_RELAY_IDENTITY' });
    const html = createMetadataIdTokenProvider({ fetchImpl: async () => new Response('<html>', { status: 200 }) });
    await assert.rejects(html(RELAY), { code: 'PIVOTA_RELAY_IDENTITY' });
  });
});

describe('metadata ID token provider: background refresh', () => {
  // A metadata server that answers only when the test says so.
  function slowMetadata(clock) {
    const pending = [];
    let n = 0;
    const fetchImpl = () => {
      n += 1;
      return new Promise((resolve, reject) => {
        pending.push({
          // exp follows the fake clock, so every mint is a different token.
          answer: (lifetimeS = 3600) => resolve(new Response(jwt(Math.floor(clock.t / 1000) + lifetimeS), { status: 200 })),
          fail: () => resolve(new Response('down', { status: 503 })),
          reject,
        });
      });
    };
    return { fetchImpl, pending, count: () => n };
  }
  const settled = async (p) => {
    let done = false;
    p.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    return done;
  };

  test('a caller near expiry is served the cached token at once while ONE refresh runs', async () => {
    const clock = { t: 1_700_000_000_000 };
    const md = slowMetadata(clock);
    const provider = createMetadataIdTokenProvider({ fetchImpl: md.fetchImpl, now: () => clock.t });
    const first = provider(RELAY);
    md.pending[0].answer(3600);
    const token1 = await first;
    clock.t += 56 * 60 * 1000; // past the refresh point (55 min), before the usable end (59 min)
    const callers = [provider(RELAY), provider(RELAY), provider(RELAY)];
    for (const c of callers) assert.equal(await settled(c), true, 'served without waiting for metadata');
    for (const c of callers) assert.equal(await c, token1);
    assert.equal(md.count(), 2, 'exactly one refresh in flight for three callers');
    clock.t += 1000;
    md.pending[1].answer(3600);
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    const token2 = await provider(RELAY);
    assert.notEqual(token2, token1, 'the refreshed token is served once it lands');
    assert.equal(md.count(), 2);
  });

  test('an expired token makes the caller wait; waiters share one mint', async () => {
    const clock = { t: 1_700_000_000_000 };
    const md = slowMetadata(clock);
    const provider = createMetadataIdTokenProvider({ fetchImpl: md.fetchImpl, now: () => clock.t });
    const first = provider(RELAY);
    md.pending[0].answer(3600);
    const token1 = await first;
    clock.t += 59 * 60 * 1000 + 1; // past the usable end
    const a = provider(RELAY);
    const b = provider(RELAY);
    assert.equal(await settled(a), false, 'an expired token is not served');
    assert.equal(md.count(), 2);
    clock.t += 50;
    md.pending[1].answer(3600);
    const [ta, tb] = await Promise.all([a, b]);
    assert.equal(ta, tb);
    assert.notEqual(ta, token1);
  });

  test('no token yet: the first caller waits', async () => {
    const clock = { t: 1_700_000_000_000 };
    const md = slowMetadata(clock);
    const provider = createMetadataIdTokenProvider({ fetchImpl: md.fetchImpl, now: () => clock.t });
    const p = provider(RELAY);
    assert.equal(await settled(p), false);
    md.pending[0].answer(3600);
    assert.match(await p, /\./);
  });

  test('a refresh that returns the same near-expiry token is not repeated within 30 s; callers keep the valid token', async () => {
    const clock = { t: 1_700_000_000_000 };
    const sameToken = jwt(Math.floor(clock.t / 1000) + 3600);
    let n = 0;
    const provider = createMetadataIdTokenProvider({
      fetchImpl: async () => { n += 1; return new Response(sameToken, { status: 200 }); },
      now: () => clock.t,
    });
    assert.equal(await provider(RELAY), sameToken);
    clock.t += 56 * 60 * 1000; // past the refresh point; the server will answer the SAME token
    assert.equal(await provider(RELAY), sameToken);
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(n, 2, 'one refresh');
    for (let i = 0; i < 20; i += 1) {
      clock.t += 1000; // 20 calls over 20 s
      assert.equal(await provider(RELAY), sameToken, 'still served');
      for (let j = 0; j < 3; j += 1) await new Promise((r) => setImmediate(r));
    }
    assert.equal(n, 2, 'no refresh repeated within the interval');
    clock.t += 10_001; // 30 s since the refresh landed
    await provider(RELAY);
    assert.equal(n, 3, 'the next refresh after the interval');
  });

  test('a failed background refresh keeps serving the valid token, and is retried only after the backoff', async () => {
    const clock = { t: 1_700_000_000_000 };
    const md = slowMetadata(clock);
    const provider = createMetadataIdTokenProvider({ fetchImpl: md.fetchImpl, now: () => clock.t });
    const first = provider(RELAY);
    md.pending[0].answer(3600);
    const token1 = await first;
    clock.t += 56 * 60 * 1000;
    assert.equal(await provider(RELAY), token1);
    md.pending[1].fail();
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(await provider(RELAY), token1, 'still served');
    assert.equal(md.count(), 2, 'no retry inside the backoff');
    clock.t += 10_001;
    assert.equal(await provider(RELAY), token1);
    assert.equal(md.count(), 3, 'retried after the backoff');
  });
});
