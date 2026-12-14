'use strict';

// A sandbox-only read. No buyer, request body, redirect, caller URL, service key,
// product write or checkout tool. Backend verifies the test key and merchant scope.
const { agentApiKeyFormatOk } = require('../config/sandbox');
const { brandedSandbox, portalOrigin } = require('../config/sandboxPortalCors');

const PATH = '/sandbox/checkout-examples';
const UPSTREAM = '/agent/v2/commerce/purchases/sandbox/examples';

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
