'use strict';

// Merchant metadata only. Do not import payment clients, accept URLs or follow discovered endpoints.
const { merchantDoorFetchFromEnv } = require('./doorRelay/relayFetch');
const { forbiddenHostName } = require('./ucpBuyerAgentClient');

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VERSION = /^\d{4}-\d{2}-\d{2}$/;
const CHECKOUT = 'dev.ucp.shopping.checkout';
const LIMIT = 128 * 1024;

function version(value) {
  return typeof value === 'string' && VERSION.test(value);
}

function publishes(doc, protocol) {
  if (protocol === 'acp') {
    const services = doc?.capabilities?.services;
    return version(doc?.protocol?.version) && Array.isArray(services) && services.includes('checkout');
  }
  const profile = doc?.ucp;
  if (!version(profile?.version)) return false;
  const caps = profile.capabilities;
  if (Array.isArray(caps)) {
    return caps.some(c => c === CHECKOUT || c?.name === CHECKOUT || c?.id === CHECKOUT);
  }
  const entry = caps?.[CHECKOUT];
  return (Array.isArray(entry) ? entry : [entry]).some(c => version(c?.version));
}

function validHost(host) {
  return typeof host === 'string' && host.length <= 253 && HOST.test(host) && !forbiddenHostName(host)
    && !/(^|\.)(pivota\.cc|agenpaz\.com|agenpas\.com)$/.test(host);
}

function protocolReader({ env = process.env, transport = merchantDoorFetchFromEnv, now = Date.now } = {}) {
  const pending = new Map();
  // Only previews may reuse a recent positive. Starts and workers require a current answer.
  const cache = new Map();
  async function lookup(host) {
    const send = transport({ env });
    if (!send) return null;
    const signal = AbortSignal.timeout(1600);
    for (const [protocol, path] of [['ucp', '/.well-known/ucp'], ['acp', '/.well-known/acp.json']]) {
      const response = await send('https://' + host + path, {
        method: 'GET', redirect: 'error', signal, timeoutMs: 1150,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      });
      if ([404, 410].includes(response.status)) continue;
      if (response.headers.get('age') && response.headers.get('age') !== '0') return null;
      if (response.status !== 200 || !/^application\/(?:[a-z0-9.-]+\+)?json\b/i.test(response.headers.get('content-type') || '')) return null;
      const raw = await response.arrayBuffer();
      if (raw.byteLength > LIMIT) return null;
      if (publishes(JSON.parse(Buffer.from(raw).toString('utf8')), protocol)) {
        return { host, protocol, observed_at: Math.floor(now() / 1000) };
      }
    }
    return null;
  }
  return async (host, preview) => {
    if (!validHost(host)) return { status: 400 };
    const recent = cache.get(host);
    if (preview && recent && now() - recent.observed_at * 1000 < 15000) {
      return { status: 200, body: recent };
    }
    cache.delete(host);
    if (!pending.has(host)) {
      if (pending.size >= 64) return { status: 503 };
      pending.set(host, lookup(host).catch(() => null).finally(() => pending.delete(host)));
    }
    const answer = await pending.get(host);
    if (!answer) return { status: 404 };
    if (cache.size >= 512) cache.delete(cache.keys().next().value);
    cache.set(host, answer);
    return { status: 200, body: answer };
  };
}

module.exports = { protocolReader };
