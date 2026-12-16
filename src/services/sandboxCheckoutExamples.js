'use strict';

// A sandbox-only read. No buyer, request body, redirect, caller URL, service key,
// product write or checkout tool. Backend verifies the test key and merchant scope.
const { agentApiKeyFormatOk } = require('../config/sandbox');
const { brandedSandbox, portalOrigin } = require('../config/sandboxPortalCors');

const PATH = '/sandbox/checkout-examples';
const UPSTREAM = '/agent/v2/commerce/purchases/sandbox/examples';

// The store's own product page for the product-URL lane (prepare_purchase / start_purchase with
// merchant_domain + product_url + variant_id). Both fields pass together or not at all: the page is
// valid only relative to its store. Anything else is left off the example, never thrown.
// The shapes prepare_purchase's product-link selector accepts (mcp-server/src/purchaseLink.js), so an example that
// passes here is one the partner can send there unchanged.
const MERCHANT_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PRODUCT_PATH = /^\/products\/[A-Za-z0-9_-]{1,255}$/;
const MAX_PRODUCT_URL = 2048;

function storePage(item) {
  const domain = item.merchant_domain;
  const url = item.product_url;
  if (typeof domain !== 'string' || !MERCHANT_DOMAIN.test(domain)
      || typeof url !== 'string' || url.length > MAX_PRODUCT_URL) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname;
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port !== ''
      || (host !== domain && host !== 'www.' + domain) || !PRODUCT_PATH.test(parsed.pathname)) return null;
  // The WHATWG parser repairs input (case, backslashes, tabs, dot segments, a bare `?`): only a URL that
  // is already exactly its parsed form passes. It is served without the default port, the one spelling
  // prepare_purchase's selector reads, so what the partner sends is what was checked here.
  const page = `https://${host}${parsed.pathname}`;
  if (url !== page && url !== `https://${host}:443${parsed.pathname}`) return null;
  return { merchant_domain: domain, product_url: page };
}

function publicExample(item) {
  if (!item || typeof item.merchant_id !== 'string' || !/^merch_obs_[0-9a-f]{16}$/.test(item.merchant_id)
      || typeof item.product_id !== 'string' || !/^sig_[0-9a-f]{32}$/.test(item.product_id)
      || typeof item.variant_id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(item.variant_id)
      || item.quantity !== 1 || item.expected_currency !== 'USD'
      || !Number.isSafeInteger(item.expected_unit_price_minor) || item.expected_unit_price_minor < 1) {
    throw new Error('invalid_example');
  }
  const { merchant_id, product_id, variant_id, quantity, expected_unit_price_minor, expected_currency } = item;
  const out = { merchant_id, product_id, variant_id, quantity, expected_unit_price_minor, expected_currency };
  for (const field of ['title', 'variant_title']) {
    if (typeof item[field] === 'string' && item[field].length <= 500) out[field] = item[field];
  }
  const page = storePage(item);
  if (page) Object.assign(out, page);
  return out;
}

function mountSandboxCheckoutExamples(app, { baseUrl, fetchImpl, enabled }) {
  app.all(PATH, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Vary', 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method');
    if (!brandedSandbox(req) || req.originalUrl !== PATH) return res.sendStatus(404);
    try {
      if (!(await enabled())) return res.sendStatus(404);
    } catch {
      return res.status(503).json({ sandbox: true, error: 'examples_unavailable' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !portalOrigin(origin)) return res.sendStatus(403);
    if (req.method === 'OPTIONS') {
      if (!origin || req.headers['access-control-request-method'] !== 'GET'
          || String(req.headers['access-control-request-headers']).trim().toLowerCase() !== 'x-agent-api-key') {
        return res.sendStatus(403);
      }
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'X-Agent-API-Key');
      return res.sendStatus(204);
    }
    if (req.method !== 'GET') return res.sendStatus(405);
    if (['cookie', 'authorization', 'x-agent-user-jwt', 'x-checkout-token', 'x-api-key']
      .some(h => req.headers[h] !== undefined)) return res.sendStatus(403);
    if (origin) res.set('Access-Control-Allow-Origin', origin);
    const key = req.headers['x-agent-api-key'];
    if (!agentApiKeyFormatOk(key)) return res.status(401).json({ sandbox: true, error: 'test_key_required' });
    try {
      const reply = await fetchImpl(baseUrl + UPSTREAM, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { 'X-API-Key': key, Accept: 'application/json' },
      });
      if ([401, 403, 429].includes(reply.status)) {
        return res.status(reply.status).json({ sandbox: true, error: reply.status === 429 ? 'rate_limited' : 'access_denied' });
      }
      if (reply.status !== 200) throw new Error('examples_unavailable');
      const data = await reply.json();
      if (data?.sandbox !== true || !Array.isArray(data.examples) || data.examples.length > 2) {
        throw new Error('invalid_sandbox_response');
      }
      const examples = data.examples.map(publicExample);
      if (!examples.length && data.reason !== 'no_verified_examples') throw new Error('invalid_empty_response');
      return res.json({ sandbox: true, examples, ...(!examples.length && { reason: 'no_verified_examples' }) });
    } catch {
      return res.status(503).json({ sandbox: true, error: 'examples_unavailable' });
    }
  });
}

module.exports = { mountSandboxCheckoutExamples };
