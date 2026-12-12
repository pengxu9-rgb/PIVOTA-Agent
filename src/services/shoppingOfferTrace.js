'use strict';

// Shopping Agent events are observations only. The signed-in partner purchase path
// below uses different credentials, a different endpoint and a different scope.
const { createHmac, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { isSandbox } = require('../config/sandbox');
const { isSyntheticCall } = require('../guardrails/syntheticContext');
const { headerValue } = require('./reapAgenticPurchaseClient');

const PATH = '/shopping-agent/offer-trace';
const EVENT_PATH = '/internal/commerce/offer-trace';
const INTENT_PATH = '/agent/v2/commerce/offer-intents';
const uiEnabled = env => env.SHOPPING_AGENT_OFFER_TRACE_ENABLED === '1';
const purchaseEnabled = env => env.AGENT_PURCHASE_OFFER_TRACE_ENABLED === '1';
const validSecret = s => typeof s === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(s);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 10000;
const country = s => typeof s === 'string' && /^[A-Z]{2}$/.test(s);
const fields = Object.freeze({
  request_id: uuid, action_id: uuid, prior_action_id: uuid, choice_action_id: uuid,
  entry_mode: s => s === 'external_link' || s === 'recommendation',
  event: s => ['requested', 'delivered', 'rendered', 'selected', 'checkout_started', 'outbound'].includes(s),
  provider: s => ['external_link', 'pivota', 'shopify_global'].includes(s),
  market: country, actor_alias: digest, offer_ref: digest, product_ref: digest,
  merchant_ref: digest, variant_ref: digest, rank: positive, quantity: positive,
  price_minor: n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000000,
  currency: s => typeof s === 'string' && /^[A-Z]{3}$/.test(s),
  is_test: value => value === true,
});

function validObservation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!['request_id', 'action_id', 'entry_mode', 'event'].every(k => Object.hasOwn(body, k))) return false;
  if (!Object.entries(body).every(([key, v]) => Object.hasOwn(fields, key) && fields[key](v))) return false;
  if (Object.hasOwn(body, 'price_minor') !== Object.hasOwn(body, 'currency')) return false;
  // The Shopping Agent pilot is US canary only. Partner purchase telemetry
  // has independent test-agent controls in the backend.
  if (body.market !== 'US' || body.is_test !== true) return false;
  if (body.event === 'requested') return (body.entry_mode === 'external_link' && body.provider === 'external_link')
    || (body.entry_mode === 'recommendation' && body.provider === 'pivota');
  if (body.entry_mode !== 'recommendation' || !body.product_ref) return false;
  if (body.prior_action_id && (body.event !== 'selected' || body.prior_action_id === body.action_id)) return false;
  if (body.choice_action_id && (body.event !== 'checkout_started' || body.choice_action_id === body.action_id)) return false;
  if (body.provider === 'shopify_global') {
    // Only an opaque presentation reference and a position. Never store a
    // standing merchant/product index from partner catalog responses.
    if (['offer_ref', 'merchant_ref', 'variant_ref', 'price_minor', 'quantity'].some(k => Object.hasOwn(body, k))) return false;
    return ['delivered', 'rendered', 'outbound'].includes(body.event) && !!body.rank;
  }
  if (body.provider !== 'pivota') return false;
  if (body.event === 'selected') return !!body.merchant_ref && !!body.quantity;
  if (body.event === 'checkout_started') return !!body.merchant_ref && !!body.quantity && !!body.choice_action_id && !!body.price_minor;
  return !!body.rank;
}

function authorized(req, secret) {
  if (!validSecret(secret)) return false;
  const got = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.from('Bearer ' + secret);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// Neither endpoint returns data used by the shopping flow. Never echo, inspect or
// log the body, retry a POST, follow redirects, or let IAM/token refresh extend
// the wait beyond the deadline. The buyer's purchase is a separate operation.
async function post({ baseUrl, fetchImpl, budgetMs }, path, body, headers) {
  const abort = new AbortController();
  let timer;
  try {
    const base = new URL(baseUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') return false;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { abort.abort(); resolve(false); }, budgetMs);
    });
    const send = async () => {
      const res = await fetchImpl(base.origin + path, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res?.body?.cancel) void res.body.cancel().catch(() => {});
      return res?.status === 202;
    };
    return await Promise.race([deadline, send()]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function mountShoppingOfferTrace(app, { env = process.env, baseUrl, fetchImpl, blockedHost, budgetMs = 700 }) {
  const parse = express.json({ limit: 2048, inflate: false });
  app.post(PATH, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!uiEnabled(env) || isSandbox(env) || blockedHost(req) || isSyntheticCall()) return res.sendStatus(404);
    if (req.get('origin') || !authorized(req, env.SHOPPING_AGENT_OFFER_TRACE_SECRET)) return res.sendStatus(401);
    if (req.url.includes('?') || !req.is('application/json')) return res.sendStatus(400);
    parse(req, res, err => err ? res.sendStatus(err.status === 413 ? 413 : 400) : next());
  }, async (req, res) => {
    if (!validObservation(req.body)) return res.sendStatus(400);
    const secret = env.OFFER_TRACE_INTERNAL_SECRET;
    if (!validSecret(secret) || secret === env.SHOPPING_AGENT_OFFER_TRACE_SECRET) return res.sendStatus(503);
    const ok = await post({ baseUrl, fetchImpl, budgetMs }, EVENT_PATH, req.body, { Authorization: 'Bearer ' + secret });
    return res.status(ok ? 202 : 503).end();
  });
}

// Stable across retries and refreshed sessions. Keep the MCP key, the verified
// user_ref and the raw agent identifier off the trace. The backend derives and
// enforces ownership independently using the normal agent and buyer credentials.
function traceId(secret, domain, ctx, key) {
  const bytes = createHmac('sha256', secret)
    .update(JSON.stringify(['mcp-purchase-trace:v1', domain, ctx.agent_id, ctx.user_ref, key])).digest();
  // Fit the backend's opaque UUID envelope without reusing the purchase key.
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const h = bytes.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
}

function createPurchaseOfferTrace({ env = process.env, baseUrl, authHeaders, fetchImpl, budgetMs = 250, logger }) {
  return async function traceOffer(client, args, ctx) {
    try {
      if (!purchaseEnabled(env) || isSandbox(env) || isSyntheticCall() || !ctx?.agent_id || !ctx.user_ref ||
          !ctx.acp_session_id || !client?.hasCallerCredentials?.() || typeof client.startPurchase !== 'function') return client;
      const key = env.AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY;
      if (!validSecret(key) || key === env.OFFER_TRACE_INTERNAL_SECRET || key === env.SHOPPING_AGENT_OFFER_TRACE_SECRET) return client;
      const supplied = authHeaders();
      const apiKey = headerValue(supplied, 'X-API-Key');
      const buyer = headerValue(supplied, 'X-Agent-User-JWT');
      if (!apiKey || !buyer) return client;
      const headers = { 'X-API-Key': apiKey, 'X-Agent-User-JWT': buyer };
      const auth = headerValue(supplied, 'Authorization');
      if (auth) headers.Authorization = auth;
      // Only after the tool's selector and session checks. Both selectors later
      // collapse to item_source=cart_link. Never infer entry mode from that value.
      const link = Object.hasOwn(args, 'product_url');
      const market = link ? 'US' : args.shipping_address?.country?.trim().toUpperCase();
      const trace = {
        request_id: traceId(key, 'request', ctx, args.idempotency_key),
        action_id: traceId(key, 'action', ctx, args.idempotency_key),
        entry_mode: link ? 'external_link' : 'recommendation',
        ...(country(market) ? { market } : {}),
      };
      const ok = await post({ baseUrl, fetchImpl, budgetMs }, INTENT_PATH, trace, headers);
      if (!ok) {
        try { logger?.warn?.({ event: 'purchase_offer_intent_unavailable' }, 'purchase offer intent unavailable'); } catch {}
      }
      // Regardless of the intent response, attach the same metadata to the one
      // normal purchase POST. Preserve every transport option (e.g. door proof).
      return {
        hasCallerCredentials: () => client.hasCallerCredentials(),
        startPurchase: (body, ...rest) => client.startPurchase({ ...body, offer_trace: trace }, ...rest),
      };
    } catch {
      return client;
    }
  };
}

module.exports = { createPurchaseOfferTrace, mountShoppingOfferTrace, uiEnabled, purchaseEnabled, PATH };
