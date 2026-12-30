'use strict';

/*
 * agentPurchaseCreateClient.js — the gateway's client for pivota-backend's rail-neutral purchase CREATE,
 * `POST /agent/v2/commerce/purchases` (backend payment orchestration P2c; the backend picks the payment rail).
 *
 * The body is the backend Reap route's cart-link create body plus an optional `payment_preference.rail`. The
 * backend answers 202 with a purchase on the rail it chose: an A2A-rail purchase as
 * `{purchase_id: "ap_…", rail: "a2a", state, rail_state, poll_after_seconds, variant_title}`, or a request it
 * handed to the Reap route in that route's own shape (`{purchase_id: "rp_…", status, …}`).
 *
 * ONE POST, NOTHING ELSE. No retry, no read: the caller reads the purchase back through
 * src/services/agentPurchaseReadClient.js. Outcomes, the same five kinds as src/services/reapAgenticPurchaseClient.js:
 *
 *   accepted         202 with a well-formed id on a known rail: `{ purchaseId, rail, state }`
 *   refused          a 400/409 whose reason is on CREATE_REFUSALS, in the backend's documented envelope: the backend
 *                    DEFINITELY opened nothing for this body. Two recognized 429s are the agent allowance and
 *                    the store check cooldown on a product link.
 *   unavailable      everything else: a 404 (dark door, or a rail choice it cannot honour), a 401/403, a 5xx, a
 *                    timeout, a malformed or oversized body. NEVER a statement that nothing was created: the caller
 *                    must treat the outcome as unknown and retry the SAME idempotency key, or read the purchase.
 *   rejected         401: the backend refused the caller's credentials, before any write (no retry can fix it)
 *   not_available    404 `not_available` (the door is dark) or `not_available_on_this_rail` (an explicit rail choice
 *                    it cannot honour), in the documented envelope: this call opened nothing, and repeating it cannot
 *                    help. (A dark door answers before its key lookup: an EARLIER call's purchase may still exist.)
 *   unauthenticated  the request context has no agent key or no buyer token: no request is made, and the INTERNAL
 *                    key is never substituted (`allowInternalFallback: false` at the host)
 *
 * PII. The body carries the buyer's email and address: to the backend and nowhere else. Logs carry an event
 * name, an outcome, a reason code and an HTTP status; never a body, a header or an id.
 */

const { KIND, canonicalBackendReasonCode, headerValue, parseJson } = require('./reapAgenticPurchaseClient');
const { readPaymentMethods } = require('./paymentMethods');
const { GATEWAY_IDENTITY_HEADER, gatewayIdentityProvider, gatewayIdentityToken } = require('./gatewayPurchaseIdentity');
const { guestBrowserGatewayEnabled, linkCurrencies } = require('../config/agenpazGuestBrowserGateway');
const { isSandbox } = require('../config/platform');
const compatibility = require('./checkoutCompatibility');
const { NATIVE_ID, isStorefrontSelection, isReadablePath, isStorefrontId, isEncodedCatalogPath } = require('./storefrontProduct');
const { LIMIT, readVerificationReason, readStoreCheckDelay } = require('./storefrontRefusal');
const { promotionFields, productPromotionFields, cartCheckFields, CART_CHECK_HEADER, CART_CHECK_VERSION } = require('./agenpazPromotion');
const { sanitizeFieldErrors } = require('../agenpas/shippingAddress');
const { readBackendMarketRefusal, BACKEND_REASON: BACKEND_MARKET_REASON } = require('./marketNotSupported');

const AGENT_PURCHASES_PATH = '/agent/v2/commerce/purchases';
const PRODUCT_SELECTIONS_PATH = '/agent/v2/commerce/product-selections';
const BASKETS_PATH = '/agent/v2/commerce/baskets';

/*
 * THE GATEWAY'S OWN IDENTITY on EVERY purchase POST (create and prepare): src/services/gatewayPurchaseIdentity.js, on
 * the PURCHASE channel's own audience (src/server.js `getStartPurchaseGatewayIdentity`, PIVOTA_PURCHASE_OIDC_AUDIENCE).
 * Asked once per POST, before the request's abort timer; no token = no header, and the request goes as before.
 * The backend also reads a `door_read` ONLY when this header carries the gateway's Google-signed Cloud Run identity
 * token (pivota-backend services/a2a_door_live_proof.py `from_gateway`): the agent's key and the buyer's token are the
 * CALLER's, so a read sent with them alone could be anyone's. Hence:
 *   - a `door_read` comes ONLY from `options.doorRead` (the tool's own reader); one inside `body` is always dropped;
 *   - the read is sent only beside the header. No token (no metadata server, a timeout, an unsafe value): the read is
 *     dropped and the purchase goes as before.
 */
// Longer than the read's 2 s: the backend create does more (eligibility, the catalog read, the click, one
// transaction). Still well inside the edge's ~13 s first-byte limit, together with the 2 s read-back.
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 50;
const MAX_BODY_CHARS = 64 * 1024;
// A rail's own purchase id: the A2A rail's (`ap_`), Reap's (`rp_`) or the Shop Pay rail's (`sp_`, ADR-036), each
// `<prefix><24 hex>`.
const RAIL_PURCHASE_ID_RE = /^(?:ap|rp|sp)_[0-9a-f]{24}$/;
const RAIL_BY_PREFIX = Object.freeze({ ap_: 'a2a', rp_: 'reap', sp_: 'shop_pay' });
const STATE_RE = /^[a-z_]{1,32}$/;

// The backend's DEFINITE create refusals (routes/agent_commerce_reap.py `_REFUSAL_STATUS`, which the rail-neutral
// door shares, plus that door's own `amount_over_limit`). Only these, at exactly this status, say "nothing was
// opened". A gate answer (404) is deliberately absent: it never authorizes another route.
const CREATE_REFUSALS = Object.freeze({
  invalid_request: 400, invalid_address: 400, invalid_return_url: 400,
  currency_unsupported: 400, invalid_offer_code: 400, consent_required: 400,
  // The A2A door's market refusals (pivota-backend services/payment_orchestration/a2a_shipping_address.py): the
  // address's market is not served on that rail, or no market could be named at all. Nothing is opened.
  shipping_country_unsupported: 400, shipping_market_unknown: 400,
  merchant_not_eligible: 409, merchant_disabled: 409, merchant_not_purchasable: 409,
  buyer_unlinked: 409, row_not_found: 409, row_unpriced: 409,
  row_price_ambiguous: 409, row_not_shopify: 409, row_variant_unverified: 409,
  seller_identity_unverified: 409, row_currency_mismatch: 409, row_price_stale: 409,
  row_variant_ambiguous: 409, idempotency_conflict: 409, price_changed: 409,
  amount_over_limit: 409,
  // No payment program that is on takes the method the buyer stated (services/payment_orchestration/payment_programs.py):
  // decided after the key lookup and before any read of the store or write.
  payment_method_not_available: 400,
  // The buyer already has a purchase of this item that was paid or may have been (pivota-backend
  // routes/agent_commerce_purchases.py `_refuse_if_in_progress`), raised inside the create's transaction before its insert.
  purchase_in_progress: 409,
  // Migration 333 self-service go-live: this authenticated production agent is not yet approved for live purchases
  // (or is paused). Raised after the key lookup (a retry still replays) and before any store read or write.
  agent_go_live_required: 409,
});

// The refusals that name a purchase of the caller's own: the one its key opened, or the one already in progress.
const NAMES_A_PURCHASE = new Set(['idempotency_conflict', 'purchase_in_progress']);

// The starter caps' refusal (pivota-backend services/payment_orchestration/starter_caps.py): a newly approved agent's
// daily order count or spend, across all its buyers, is used up. Raised on the create only, after the idempotency-key
// lookup and its replay (a replay is never capped) and before the router and any write, so nothing was opened. Its
// envelope is the 429 class, RATE_LIMIT_EXCEEDED (tests/fixtures/agent-daily-limit-backend-wire), which the shared
// reason reader does not read; so it is read here, exactly, and only for this one code at this one status.
const DAILY_LIMIT_REFUSAL = Object.freeze({ code: 'agent_daily_limit_reached', status: 429 });

/** `agent_daily_limit_reached` when a create's answer is exactly the backend's 429 envelope for it, else null. */
function dailyLimitRefusal(status, body) {
  const code = DAILY_LIMIT_REFUSAL.code;
  if (status !== DAILY_LIMIT_REFUSAL.status || !isPlainObject(body) || body.status !== 'error') return null;
  const { error, detail } = body;
  if (!isPlainObject(error) || error.code !== 'RATE_LIMIT_EXCEEDED' || error.message !== code
    || !isPlainObject(error.details) || error.details.error !== code) return null;
  if (Object.prototype.hasOwnProperty.call(body, 'detail') && (!isPlainObject(detail) || detail.error !== code)) return null;
  return code;
}

// A PRODUCT-LINK request's further definite refusals (create and prepare), verified against pivota-backend
// routes/agent_commerce_purchases.py (main and #3104): on the URL create both are raised BEFORE ANY WRITE --
// `attempt_retired` by the idempotency-key lookup itself (a read: the key holds an operator's retirement marker for an
// attempt verified unopened), `seller_excluded` after that lookup and the merchant gates, before the click row and the
// purchase transaction (`_open_a2a_purchase`; the link policy pins the A2A rail, so the Reap route never opens one).
// The catalog create keeps them unknown: not verified for every rail it may reach.
// `market_not_supported` (400): the link's market is not one the backend's A2A markets serve (its `a2a_markets`),
// raised on prepare before any read of the store, and on the URL create after the key lookup and before any write.
const LINK_REFUSALS = Object.freeze({
  product_ambiguous: 409, seller_excluded: 409, attempt_retired: 409, market_not_supported: 400,
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/** The purchase a refusal in NAMES_A_PURCHASE names: `detail.purchase_id` (the app envelope) or a top-level `purchase_id`. */
function conflictPurchaseId(body) {
  if (!isPlainObject(body)) return null;
  const candidates = [isPlainObject(body.detail) ? body.detail.purchase_id : undefined, body.purchase_id];
  const found = candidates.find((value) => railOf(value) !== null);
  return found || null;
}

// The chat's delivery details (pivota-backend POST .../{id}/delivery-details): every 409 that says "nothing was changed".
const DELIVERY_REFUSALS = new Set([
  'delivery_details_already_set', 'delivery_details_closed', 'purchase_ended', 'shipping_country_unsupported',
]);
const DELIVERY_SAVED = new Set(['added', 'already_saved']);
const DELIVERY_PURCHASE_ID_RE = /^(?:pp|ap|rp|sp)_[0-9a-f]{24}$/;

// The A2A rail's markets (the backend's a2a_markets.MARKETS). A country refusal's `markets` is read only when every
// entry is one of these, once each: our own codes, never a request value.
const RAIL_MARKETS = Object.freeze(['US', 'CA', 'AU', 'NZ', 'SG', 'JP', 'KR', 'TW', 'HK']);

/** The markets a 400 `shipping_country_unsupported` names as switched on (`detail.markets`, else `markets`), or null
 * when absent or not exactly a list of known market codes. */
function refusalMarkets(body) {
  if (!isPlainObject(body)) return null;
  const value = isPlainObject(body.detail) && body.detail.markets !== undefined ? body.detail.markets : body.markets;
  if (!Array.isArray(value) || value.length === 0 || value.length > RAIL_MARKETS.length) return null;
  if (!value.every((code) => RAIL_MARKETS.includes(code)) || new Set(value).size !== value.length) return null;
  return [...value];
}

// Version negotiation for the authenticated purchase hop only. The backend verifies
// gateway OIDC, the agent grant, buyer and merchant independently. Never copy a
// policy header from an inbound request or add an eligibility claim to tool input.
const AGENPAZ_POLICY_HEADER = 'X-Pivota-AgenPaz-Policy';

function isStorefrontPurchaseLink(body, prepare) {
  if (body.item_source !== 'cart_link' || typeof body.merchant_domain !== 'string'
    || typeof body.product_url !== 'string' || !body.product_url.startsWith('https://')
    || (!(prepare && !Object.hasOwn(body, 'variant_id')) && typeof body.variant_id !== 'string')
    || body.product_key !== undefined || body.magento_checkout !== undefined) return false;
  if (prepare && body.purpose === 'product_read') {
    const prefix = 'https://' + body.merchant_domain;
    const path = body.product_url.slice(prefix.length);
    return body.quantity === 1 && Object.hasOwn(linkCurrencies, body.market_country)
      && body.product_url.startsWith(prefix) && (isReadablePath(path) || isEncodedCatalogPath(path, body.variant_id, body.market_country))
      && (!Object.hasOwn(body, 'variant_id') || isStorefrontId(body.variant_id));
  }
  if (Object.hasOwn(body, 'variant_id') && !NATIVE_ID.test(body.variant_id)) {
    const prefix = 'https://' + body.merchant_domain;
    const path = body.product_url.slice(prefix.length);
    if (!body.product_url.startsWith(prefix) || !isStorefrontSelection(path, body.variant_id) || body.quantity !== 1) return false;
  }
  if (prepare) return Object.hasOwn(linkCurrencies, body.market_country) && body.payment_preference === undefined;
  const country = body.buyer?.shipping_address?.country ?? 'US';
  return Object.hasOwn(linkCurrencies, country) && linkCurrencies[country] === body.expected_currency && body.payment_preference?.rail === 'a2a'
    && body.payment_preference.source === 'link_policy';
}

/** The rail a purchase id belongs to, or null. */
function railOf(purchaseId) {
  if (typeof purchaseId !== 'string' || !RAIL_PURCHASE_ID_RE.test(purchaseId)) return null;
  return RAIL_BY_PREFIX[purchaseId.slice(0, 3)] || null;
}

/**
 * @param {{
 *   baseUrl: string,
 *   authHeaders: () => object,
 *   gatewayIdentity?: { getToken: () => Promise<string|null> },  // the gateway's purchase identity, every POST
 *   fetchImpl?: Function,
 *   timeoutMs?: number,
 *   env?: object,  // read per request for AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED; default process.env
 *   logger?: { info?: Function, warn?: Function },
 * }} deps
 */
function createAgentPurchaseCreateClient(deps = {}) {
  const baseUrl = String(deps.baseUrl || '').trim().replace(/\/+$/, '');
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const authHeaders = typeof deps.authHeaders === 'function' ? deps.authHeaders : () => ({});
  const gatewayIdentity = gatewayIdentityProvider(deps);
  const timeoutMs = clampTimeout(deps.timeoutMs);
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;

  function log(level, fields) {
    if (!logger) return;
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.warn;
    try {
      fn.call(logger, { event: 'agent_purchase_backend_create', ...fields }, 'agent purchase backend create');
    } catch {
      // A logger fault must never change the answer.
    }
  }

  function requestHeaders() {
    let supplied;
    try {
      supplied = authHeaders();
    } catch {
      supplied = null;
    }
    const apiKey = headerValue(supplied, 'X-API-Key');
    const userJwt = headerValue(supplied, 'X-Agent-User-JWT');
    const oauth = headerValue(supplied, 'X-Pivota-Purchase-OAuth');
    if (!apiKey || Boolean(userJwt) === Boolean(oauth)) return null;
    const buyer = oauth ? { 'X-Pivota-Purchase-OAuth': oauth } : { 'X-Agent-User-JWT': userJwt };
    const out = {
      'X-API-Key': apiKey, ...buyer, Accept: 'application/json', 'Content-Type': 'application/json',
    };
    const authorization = headerValue(supplied, 'Authorization');
    if (authorization) out.Authorization = authorization;
    return out;
  }

  /** True when this request carries both credentials the backend needs (no request is made). */
  function hasCallerCredentials() {
    return requestHeaders() !== null;
  }

  /**
   * Open one purchase. Resolves a `{ kind, ... }`; never throws. `options.doorRead`: the tool's own live read of
   * the chosen variant, sent only beside the gateway's identity header (see the header note).
   */
  async function startPurchase(body, options) {
    if (!isPlainObject(body)) return { kind: KIND.unavailable, code: 'invalid_body' };
    const headers = requestHeaders();
    if (!headers) {
      log('info', { outcome: KIND.unauthenticated });
      return { kind: KIND.unauthenticated };
    }
    if (!baseUrl || typeof fetchImpl !== 'function') {
      log('warn', { outcome: KIND.unavailable, code: 'unconfigured' });
      return { kind: KIND.unavailable, code: 'unconfigured' };
    }
    let sent = body;
    if (Object.prototype.hasOwnProperty.call(body, 'door_read')) {
      const { door_read: _callerRead, ...rest } = body; // never a caller's read
      sent = rest;
    }
    const doorRead = isPlainObject(options) && isPlainObject(options.doorRead) ? options.doorRead : null;
    return post(AGENT_PURCHASES_PATH, sent, headers, body.product_url !== undefined, doorRead);
  }

  /** The same authenticated private hop, with a fixed read-only route. No fallback to create. */
  async function preparePurchase(body) {
    const headers = requestHeaders();
    if (!headers) return { kind: KIND.unauthenticated };
    if (!baseUrl || typeof fetchImpl !== 'function') return { kind: KIND.unavailable, code: 'unconfigured' };
    if (!isPlainObject(body)) return { kind: KIND.unavailable, code: 'invalid_body' };
    return post(AGENT_PURCHASES_PATH + '/prepare', body, headers, true, null);
  }

  /** ONE bounded POST. The gateway's identity is asked first (its own budget, outside this request's timer). */
  async function post(path, body, headers, linkRequest, doorRead) {
    const prepare = path === AGENT_PURCHASES_PATH + '/prepare';
    const identity = await gatewayIdentityToken(gatewayIdentity);
    let sent = body;
    // The guest-browser lane's policy, only while AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED is on (read per request).
    // Off: no policy header and the client's own capped timeout, exactly as before the lane.
    const env = deps.env || process.env;
    const storefrontLink = Boolean(identity) && Boolean(linkRequest) && isStorefrontPurchaseLink(body, prepare);
    if (identity) {
      headers[GATEWAY_IDENTITY_HEADER] = identity;
      if (storefrontLink && guestBrowserGatewayEnabled(env)) {
        headers[AGENPAZ_POLICY_HEADER] = 'guest-browser-v5';
      }
    }
    // Only the preview of one named item: the backend may then say what the store's own cart charges for it.
    const exactPreview = prepare && Object.hasOwn(body, 'variant_id') && body.purpose !== 'product_read';
    const requestCart = exactPreview && !(headers['X-Pivota-Purchase-OAuth'] && body.market_country === 'US' &&
      body.quantity === 1 && deps.suppressTrialCart?.() === true);
    if (requestCart) headers[CART_CHECK_HEADER] = CART_CHECK_VERSION;
    // Negotiate optional evidence only on the signed guest preview. Older
    // backends ignore the header. Never forward caller-supplied diagnostics.
    const requestCompatibility = exactPreview && body.quantity === 1 && !!headers[AGENPAZ_POLICY_HEADER] && !isSandbox(env);
    if (requestCompatibility) headers[compatibility.HEADER] = 'v2';
    if (doorRead) {
      if (identity) sent = { ...sent, door_read: doorRead };
      else log('info', { outcome: 'door_read_dropped', code: 'no_gateway_identity' });
    }
    // A previous backend rejects these item sources. Never downgrade a pilot to partner consent.
    const mode = deps.urlPilotMode?.();
    const isolated = deps.isolatedPilot?.();
    if (isolated) {
      if (!mode || !identity || !headers[AGENPAZ_POLICY_HEADER]) return { kind: KIND.unauthenticated };
      delete headers.Authorization;
    }
    if (mode === 'gemini_review') {
      if (!isolated || !prepare || !headers['X-Pivota-Purchase-OAuth'] || sent.item_source !== 'cart_link' ||
          sent.purpose !== 'product_read' || sent.market_country !== 'US' || sent.quantity !== 1 ||
          Object.keys(sent).some(k => !['purpose', 'item_source', 'merchant_domain', 'product_url',
            'market_country', 'quantity', 'variant_id'].includes(k))) return { kind: KIND.unauthenticated };
      sent = { ...sent, item_source: mode };
    } else if (mode) {
      if (!['url_partner', 'url_pilot'].includes(mode) || sent.item_source !== 'cart_link' ||
          (mode === 'url_pilot') !== !!headers['X-Pivota-Purchase-OAuth']) return { kind: KIND.unauthenticated };
      sent = { ...sent, item_source: mode };
    }
    const hosted = !!mode || !!headers['X-Pivota-Purchase-OAuth'];
    let payload;
    try {
      payload = JSON.stringify(sent);
    } catch {
      return { kind: KIND.unavailable, code: 'invalid_body' };
    }
    const completed = isolated ? require('./urlPilotDispatch').beginPost() : null;
    if (isolated && !completed) return { kind: KIND.unauthenticated };
    const controller = new AbortController();
    // NOT unref()'d: an unref'd timer behind an awaited fetch lets the loop drain and the deadline never fires.
    // A signed product link can require the native read, a rendered product
    // and the usual admission checks. Keep custom timeouts and other routes unchanged.
    const budget = storefrontLink && guestBrowserGatewayEnabled(env) && deps.timeoutMs == null ? 8500 : timeoutMs;
    const timer = setTimeout(() => controller.abort(), budget);
    let status;
    let parsed;
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST', headers, body: payload, signal: controller.signal, redirect: 'error',
      });
      status = Number(res && res.status);
      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        text = '';
      }
      parsed = text.length > MAX_BODY_CHARS ? undefined : parseJson(text);
    } catch (err) {
      // The private hop (privateBackendHop.wrapFetch) throws on a 401/403 from the backend's Cloud Run edge or app. For
      // the READ-ONLY prepare that is an authorization/configuration refusal, not an outage; a create stays unknown.
      // These two failures precede the application's fetch. A rejected
      // read can also release. A rejected create remains uncertain.
      if (['backend_iam_destination_refused', 'backend_iam_token_unavailable'].includes(err?.code)) completed?.();
      if (prepare && err && err.code === 'backend_iam_rejected') {
        completed?.();
        log('info', { outcome: 'forbidden', code: 'backend_iam_rejected' });
        return { kind: 'forbidden', code: 'backend_iam_rejected' };
      }
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { outcome: KIND.unavailable, code });
      return { kind: KIND.unavailable, code };
    } finally {
      clearTimeout(timer);
    }

    // Unknown statuses, malformed responses and timeouts retain the
    // reservation. Only the existing parser can confirm a final answer.
    const result = classifyPost(status, parsed, prepare, body, requestCart, hosted, linkRequest, requestCompatibility);
    if (result.kind !== KIND.unavailable) completed?.();
    return result;
  }

  function classifyPost(status, parsed, prepare, body, requestCart, hosted, linkRequest, requestCompatibility) {
    // Only reads and exact A2A previews can carry conditional offers. Never
    // extend the strict selection witness, options response or create request.
    const extra = prepare && isPlainObject(parsed) && Object.hasOwn(parsed, 'promotion') ? 1 : 0;
    const cartCheck = requestCart && isPlainObject(parsed) && Object.hasOwn(parsed, 'cart_check') ? 1 : 0;
    const diagnostic = requestCompatibility && isPlainObject(parsed) && Object.hasOwn(parsed, 'checkout_compatibility') ? 1 : 0;
    if (prepare && status === 200 && body.purpose === 'product_read') {
      // A read that named no item can be answered with the product's options instead of one of them.
      if (!Object.hasOwn(body, 'variant_id') && isPlainObject(parsed) && Object.keys(parsed).length === 1
        && isPlainObject(parsed.product_options)) return { kind: KIND.accepted, product_options: parsed.product_options };
      return isPlainObject(parsed) && Object.keys(parsed).length === 1 + extra && isPlainObject(parsed.product_read)
        ? { kind: KIND.accepted, product_read: parsed.product_read,
          ...productPromotionFields(parsed.promotion, parsed.product_read) }
        : { kind: KIND.unavailable, code: 'invalid_product_read' };
    }
    if (prepare && status === 200 && isPlainObject(parsed) && Object.keys(parsed).length === 2
      && !Object.hasOwn(body, 'variant_id') && parsed.execution_rail === 'a2a' && isPlainObject(parsed.options)) {
      return { kind: KIND.accepted, options: parsed.options, execution_rail: parsed.execution_rail };
    }
    if (prepare && status === 200 && isPlainObject(parsed)
      && (!(extra || cartCheck || diagnostic) || (parsed.execution_rail === 'a2a' && Object.hasOwn(body, 'variant_id')))
      && Object.keys(parsed).length === (hosted ? 5 : 2) + extra + cartCheck + diagnostic
      && typeof parsed.execution_rail === 'string' && isPlainObject(parsed.selection)) {
      return { kind: KIND.accepted, selection: parsed.selection, execution_rail: parsed.execution_rail,
        ...promotionFields(parsed.promotion, parsed.selection.currency),
        ...cartCheckFields(parsed, parsed.selection),
        ...(diagnostic ? compatibility.compatibilityFields(parsed) : {}),
        ...(hosted ? {
          consent_mode: parsed.consent_mode, consent_required: parsed.consent_required, consent_version: parsed.consent_version,
        } : {}) };
    }
    if (!prepare && status === 202) {
      const purchaseId = isPlainObject(parsed) ? parsed.purchase_id : undefined;
      const rail = railOf(purchaseId);
      // The A2A answer names its rail; Reap's own body does not (it has `status`). Either way the id decides.
      const stated = isPlainObject(parsed) && typeof parsed.rail === 'string' ? parsed.rail : rail;
      const state = rail === 'a2a' ? parsed.rail_state : parsed && parsed.status;
      if (rail && stated === rail && typeof state === 'string' && STATE_RE.test(state)) {
        log('info', { outcome: KIND.accepted, code: rail, http_status: status });
        return { kind: KIND.accepted, purchaseId, rail, state };
      }
      log('warn', { outcome: KIND.unavailable, code: 'malformed', http_status: status });
      return { kind: KIND.unavailable, code: 'malformed', http_status: status };
    }
    if (status === 429) { // the store check's own limit, by its exact envelope; any other 429 is read below
      const delay = readStoreCheckDelay(parsed);
      if (delay !== null) {
        log('info', { outcome: KIND.refused, code: LIMIT, http_status: status });
        return { kind: KIND.refused, code: LIMIT, http_status: status, retry_after_seconds: delay };
      }
    }
    const dailyLimit = prepare ? null : dailyLimitRefusal(status, parsed);
    const reason = dailyLimit || canonicalBackendReasonCode(status, parsed);
    if (status === 401) {
      log('info', { outcome: 'rejected', http_status: status });
      return { kind: 'rejected' };
    }
    if (prepare && status === 403) {
      // Read-only: a 403 is this caller not being authorized (or the service not configured) for the prepare.
      log('info', { outcome: 'forbidden', http_status: status });
      return { kind: 'forbidden', code: 'http_403', http_status: status };
    }
    if (status === 404 && (reason === 'not_available' || reason === 'not_available_on_this_rail')) {
      log('info', { outcome: 'not_available', code: reason, http_status: status });
      return { kind: 'not_available', code: reason, http_status: status };
    }
    if ((reason && CREATE_REFUSALS[reason] === status) || (linkRequest && reason && LINK_REFUSALS[reason] === status)
      || dailyLimit !== null) {
      log('info', { outcome: KIND.refused, code: reason, http_status: status });
      const refused = { kind: KIND.refused, code: reason, http_status: status };
      // Why the store's live read proved nothing (a fixed list of our own codes), for a link and a catalog item alike.
      if (reason === 'row_variant_unverified') {
        const verification = readVerificationReason(parsed, prepare && body.purpose === 'product_read');
        if (verification) refused.verification_reason = verification;
      }
      // The shop answered and named its own main address on the link's site (backend: shopify_link_evidence.py AtAnotherAddress).
      if (reason === 'seller_identity_unverified') {
        const { main_host } = isPlainObject(parsed.detail) ? parsed.detail : parsed;
        if (typeof main_host === 'string') refused.main_host = main_host;
      }
      // A 409 idempotency_conflict names the purchase the key opened, and a 409 purchase_in_progress the one already
      // open for this item (backend: owner-scoped, so the caller's own). Read from the documented places only, and only
      // a well-formed rail id.
      if (NAMES_A_PURCHASE.has(reason)) {
        const existing = conflictPurchaseId(parsed);
        if (existing) refused.existingPurchaseId = existing;
      }
      // An invalid_address can name the one field the backend could not use (its name, never its value).
      if (reason === 'invalid_address') {
        const field = isPlainObject(parsed.detail) && parsed.detail.field !== undefined ? parsed.detail.field : parsed.field;
        if (field === 'phone') refused.field = field;
      }
      // A country refusal names the markets the A2A rail ships to (the backend's, when it sends them).
      if (reason === 'shipping_country_unsupported') {
        const markets = refusalMarkets(parsed);
        if (markets) refused.markets = markets;
      }
      if (reason === 'payment_method_not_available') {
        const methods = readPaymentMethods(parsed);
        if (methods) refused.payment_methods = methods;
      }
      // A market refusal's data (src/services/marketNotSupported.js), only when every member reads as our codes.
      if (reason === 'market_not_supported') {
        const market = readBackendMarketRefusal(parsed);
        if (market) refused.market = market;
      }
      return refused;
    }
    const code = reason || (Number.isFinite(status) && status >= 500 ? 'http_5xx' : `http_${status}`);
    log('warn', { outcome: KIND.unavailable, code, http_status: status });
    return { kind: KIND.unavailable, code, http_status: status };
  }

  /**
   * The partner's product selection (pivota-backend POST /agent/v2/commerce/product-selections, Chance fix plan 3b),
   * with the caller's agent key, the buyer's token and the gateway's identity: the same credentials as prepare. Opens
   * no purchase. Outcomes: accepted {selection, created} (201 created, 200 the reference's existing row) | refused
   * {code, http_status} (a named 4xx: 409 idempotency_conflict, a store refusal, 400 invalid_request) | not_available
   * (404: the lane or the feature is off for this caller) | rejected (401) | unauthenticated | unavailable {code}.
   */
  async function createProductSelection(body) {
    const headers = requestHeaders();
    if (!headers) return { kind: KIND.unauthenticated };
    if (!baseUrl || typeof fetchImpl !== 'function') return { kind: KIND.unavailable, code: 'unconfigured' };
    if (!isPlainObject(body)) return { kind: KIND.unavailable, code: 'invalid_body' };
    const identity = await gatewayIdentityToken(gatewayIdentity);
    if (identity) headers[GATEWAY_IDENTITY_HEADER] = identity;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status;
    let parsed;
    try {
      const res = await fetchImpl(`${baseUrl}${PRODUCT_SELECTIONS_PATH}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
      });
      status = Number(res && res.status);
      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        text = '';
      }
      parsed = text.length > MAX_BODY_CHARS ? undefined : parseJson(text);
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { outcome: KIND.unavailable, code, op: 'product_selection' });
      return { kind: KIND.unavailable, code };
    } finally {
      clearTimeout(timer);
    }
    if ((status === 200 || status === 201) && isPlainObject(parsed) && typeof parsed.selection_id === 'string') {
      return { kind: KIND.accepted, selection: parsed, created: status === 201 };
    }
    const reason = canonicalBackendReasonCode(status, parsed);
    if (status === 401) return { kind: 'rejected' };
    if (status === 404 && reason === 'not_available') return { kind: 'not_available', code: reason, http_status: status };
    if (status >= 400 && status < 500 && status !== 404 && reason
      && (reason !== 'agent_go_live_required' || status === CREATE_REFUSALS.agent_go_live_required)) {
      log('info', { outcome: KIND.refused, code: reason, http_status: status, op: 'product_selection' });
      const refused = { kind: KIND.refused, code: reason, http_status: status };
      // The market refusal's data (src/services/marketNotSupported.js), only at its status and only when it reads.
      if (reason === BACKEND_MARKET_REASON && status === LINK_REFUSALS[reason]) {
        const market = readBackendMarketRefusal(parsed);
        if (market) refused.market = market;
      }
      return refused;
    }
    const code = reason || (Number.isFinite(status) && status >= 500 ? 'http_5xx' : `http_${status}`);
    log('warn', { outcome: KIND.unavailable, code, http_status: status, op: 'product_selection' });
    return { kind: KIND.unavailable, code, http_status: status };
  }

  /**
   * The partner's basket (pivota-backend POST /agent/v2/commerce/baskets, ADR-035 D7), with the same credentials as
   * the selection create. Opens no purchase. Outcomes: accepted {basket, created} (201 created, 200 the reference's
   * existing basket) | refused {code, http_status} (a named 4xx: 409 idempotency_conflict, a store refusal when every
   * store failed, 400 invalid_request) | not_available (404) | rejected (401) | unauthenticated | unavailable {code}.
   */
  async function createBasket(body) {
    const headers = requestHeaders();
    if (!headers) return { kind: KIND.unauthenticated };
    if (!baseUrl || typeof fetchImpl !== 'function') return { kind: KIND.unavailable, code: 'unconfigured' };
    if (!isPlainObject(body)) return { kind: KIND.unavailable, code: 'invalid_body' };
    const identity = await gatewayIdentityToken(gatewayIdentity);
    if (identity) headers[GATEWAY_IDENTITY_HEADER] = identity;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status;
    let parsed;
    try {
      const res = await fetchImpl(`${baseUrl}${BASKETS_PATH}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
      });
      status = Number(res && res.status);
      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        text = '';
      }
      parsed = text.length > MAX_BODY_CHARS ? undefined : parseJson(text);
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { outcome: KIND.unavailable, code, op: 'basket' });
      return { kind: KIND.unavailable, code };
    } finally {
      clearTimeout(timer);
    }
    if ((status === 200 || status === 201) && isPlainObject(parsed) && typeof parsed.basket_id === 'string') {
      return { kind: KIND.accepted, basket: parsed, created: status === 201 };
    }
    const reason = canonicalBackendReasonCode(status, parsed);
    if (status === 401) return { kind: 'rejected' };
    if (status === 404 && reason === 'not_available') return { kind: 'not_available', code: reason, http_status: status };
    if (status >= 400 && status < 500 && status !== 404 && reason
      && (reason !== 'agent_go_live_required' || status === CREATE_REFUSALS.agent_go_live_required)) {
      log('info', { outcome: KIND.refused, code: reason, http_status: status, op: 'basket' });
      return { kind: KIND.refused, code: reason, http_status: status };
    }
    const code = reason || (Number.isFinite(status) && status >= 500 ? 'http_5xx' : `http_${status}`);
    log('warn', { outcome: KIND.unavailable, code, http_status: status, op: 'basket' });
    return { kind: KIND.unavailable, code, http_status: status };
  }

  /**
   * The email and address the buyer gave in the chat, for their open purchase (docs/orchestrated-purchase-tool.md,
   * "add_delivery_details"), with the same credentials as the create. Fills what is missing, never replaces; the same call again
   * is safe. Outcomes: accepted {purchase, deliveryDetails} | invalid {field_errors: codes} | refused {code} (nothing was
   * changed) | not_found | not_available (the switch) | rejected (401) | unauthenticated | unavailable {code} (not known).
   */
  async function addDeliveryDetails(purchaseId, buyer) {
    if (typeof purchaseId !== 'string' || !DELIVERY_PURCHASE_ID_RE.test(purchaseId)) return { kind: 'not_found' };
    const headers = requestHeaders();
    if (!headers) return { kind: KIND.unauthenticated };
    if (!baseUrl || typeof fetchImpl !== 'function') return { kind: KIND.unavailable, code: 'unconfigured' };
    if (!isPlainObject(buyer)) return { kind: KIND.unavailable, code: 'invalid_body' };
    const identity = await gatewayIdentityToken(gatewayIdentity);
    if (identity) headers[GATEWAY_IDENTITY_HEADER] = identity;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status;
    let parsed;
    try {
      const res = await fetchImpl(`${baseUrl}${AGENT_PURCHASES_PATH}/${purchaseId}/delivery-details`, {
        method: 'POST', headers, body: JSON.stringify({ buyer }), signal: controller.signal, redirect: 'error',
      });
      status = Number(res && res.status);
      const text = typeof res.text === 'function' ? await res.text() : '';
      parsed = text.length > MAX_BODY_CHARS ? undefined : parseJson(text);
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { outcome: KIND.unavailable, code, op: 'delivery_details' });
      return { kind: KIND.unavailable, code };
    } finally {
      clearTimeout(timer);
    }
    const said = (kind, more = {}) => {
      log(kind === KIND.unavailable ? 'warn' : 'info', { outcome: kind, ...(more.code ? { code: more.code } : {}), http_status: status, op: 'delivery_details' });
      return { kind, ...more };
    };
    if (status === 200) {
      const { delivery_details: saved, ...purchase } = isPlainObject(parsed) ? parsed : {};
      return DELIVERY_SAVED.has(saved) && typeof purchase.state === 'string' && /^pp_[0-9a-f]{24}$/.test(purchase.purchase_id)
        && (purchase.purchase_id === purchaseId || purchase.rail_purchase_id === purchaseId)
        ? said(KIND.accepted, { purchase, deliveryDetails: saved }) : said(KIND.unavailable, { code: 'malformed' });
    }
    if (status === 422) {
      const raw = isPlainObject(parsed) ? parsed.field_errors || (isPlainObject(parsed.detail) ? parsed.detail.field_errors : undefined) : undefined;
      return said('invalid', { field_errors: sanitizeFieldErrors(raw) });
    }
    const reason = canonicalBackendReasonCode(status, parsed);
    if (status === 401) return said('rejected');
    if (status === 404 && reason === 'not_available') return said('not_available', { code: reason });
    if (status === 404 && reason === 'purchase_not_found') return said('not_found');
    if (status === 409 && DELIVERY_REFUSALS.has(reason)) return said(KIND.refused, { code: reason });
    return said(KIND.unavailable, { code: reason || (Number.isFinite(status) && status >= 500 ? 'http_5xx' : `http_${status}`) });
  }

  return { startPurchase, preparePurchase, createProductSelection, createBasket, addDeliveryDetails, hasCallerCredentials, timeoutMs };
}

module.exports = {
  AGENT_PURCHASES_PATH,
  PRODUCT_SELECTIONS_PATH,
  BASKETS_PATH,
  GATEWAY_IDENTITY_HEADER,
  CREATE_REFUSALS,
  DAILY_LIMIT_REFUSAL,
  LINK_REFUSALS,
  RAIL_MARKETS,
  RAIL_PURCHASE_ID_RE,
  createAgentPurchaseCreateClient,
  railOf,
};
