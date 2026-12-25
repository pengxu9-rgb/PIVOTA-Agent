'use strict';

/*
 * AgenPas routes (docs/agenpas.md). Mounted once in src/server.js; every request re-reads the flags.
 *
 *   GET /agenpaz/p/:purchaseId#t=<link token>      the buyer's page (HTML shell; the app is /agenpas/assets/app.js).
 *       /agenpas/p/:purchaseId                     the same page under the spelling links minted before 12-15 carry.
 *                                                  The token is in the FRAGMENT, which no browser sends: this route
 *                                                  sees only the optional read-only chat preview in the query string.
 *                                                  The page judges the link through the API (410 / 404 screens).
 *   GET /agenpas/api/p/:purchaseId                 JSON for the page: the SAFE projection (view.js). The token comes
 *                                                  ONLY in the `X-Agenpas-Link` header; a `?t=` query is ignored, so
 *                                                  a token never lands in a URL or an access log.
 *   GET /agenpas/api/p/:purchaseId/image           the purchase's product image (productImage.js): the bytes of the
 *                                                  image the backend's read names for THIS purchase, fetched server-
 *                                                  side, never a URL from the browser. Token in `X-Agenpas-Link` only;
 *                                                  404 no_image when there is none or it cannot be fetched as a JPEG,
 *                                                  PNG or WebP. app.js turns the bytes into a data: URL.
 *   GET /agenpaz/opening                          what a window shows until the payment partner's page is in it: static,
 *                                                  no script, and the one page without a Cross-Origin-Opener-Policy.
 *   GET /agenpas/assets/:name                     exact ASSETS entries: script, style, header and preview art, font
 *   GET /agenpas/dev/start?scenario=<name>         LOCAL DEVELOPMENT ONLY (devFixtures.js): mints a fixture link
 *   POST /agenpas/api/p/:purchaseId/consent        ONLY while AGENPAS_CONSENT_ENABLED is on (off: not ours, and the
 *                                                  host guard refuses it): the buyer accepted the terms and privacy
 *                                                  policy for the current step. Token in `X-Agenpas-Link`; JSON body
 *                                                  {step, offer_id, issued_at} (at most 1 kB); exact Origin, Sec-Fetch-
 *                                                  Site same-origin when sent, Content-Type application/json, or 403 /
 *                                                  415. The
 *                                                  versions recorded come from the gateway's own latest read.
 *   POST /agenpas/api/p/:purchaseId/shipping-address  ONLY while AGENPAS_COLLECT_SHIPPING is on: the buyer's shipping
 *                                                  address and email (JSON, at most 4 KB, token in `X-Agenpas-Link`).
 *                                                  409 consent_required while the step's terms are not accepted;
 *                                                  409 address_not_requested when the gateway's read shows no form;
 *                                                  409 address_not_taken for the backend's other 409s.
 *   POST /agenpas/api/p/:purchaseId/card-choice   ONLY while AGENPAS_CARD_PICKER_ENABLED is on: the card the buyer
 *                                                  approves with, {handle}, or {new_card: true} (with card_network) for "Add a new card",
 *                                                  or {saved_card: true} for the way back from it
 *                                                  (JSON, token in `X-Agenpas-Link`, exact
 *                                                  Origin, Sec-Fetch-Site same-origin when sent, or 403). 409
 *                                                  card_choice_not_offered when the gateway's own read shows no such
 *                                                  card; 409 consent_required before the approval terms; 409
 *                                                  card_choice_stale / card_choice_closed from the backend, and for
 *                                                  {saved_card} purchase_busy (send it again in a moment) or
 *                                                  new_card_added (the purchase goes on with the new card).
 *   POST /agenpas/api/p/:purchaseId/ship-to       ONLY while AGENPAS_DELIVERY_CHANGE_ENABLED is on: the buyer's corrected
 *                                                  email and address before the approval (the address write's body, the card
 *                                                  choice's checks). 409 address_changed (the page had drawn another one),
 *                                                  ship_to_closed, or purchase_busy (send it again in a moment).
 *   POST /agenpas/api/p/:purchaseId/card-page     the buyer says that their card was not added: {number}, the page's own
 *                                                  `card_page_again.number` (the card choice's checks). Goes on only while
 *                                                  the gateway's own read offers it (the backend's switch): 409
 *                                                  card_page_closed otherwise, or purchase_busy (send it again in a moment).
 *
 * DARK BY DEFAULT. While AGENPAS_ENABLED is off every request is handed straight to `next()`, so an /agenpas path
 * answers exactly what it answered before this module existed (the app's normal not-found). The same happens while
 * AGENPAS_PUBLIC_BASE_URL is unset, on any host other than its host, and for any /agenpas path not listed above.
 *
 * ABUSE VALVES on the API (process-local, like src/services/publicReadRateLimit.js): a token bucket per client IP
 * (checked first) and one per link token, each answering 429 with Retry-After, the buyer's presses apart from the reads: a
 * press is never refused because of what other pages read; and a single-flight read with a ~1 s cache per (agent id,
 * purchase id), so any number of pollers of one purchase cost the backend one read a second.
 *
 * LOGS. AgenPas's own lines carry an event, an outcome and a reason code: never the token, a header or a body, and
 * not the purchase id. Refusals are SAMPLED (the first few per reason per minute, then a count). The app's request
 * log (src/server.js) records `req.path`, which DOES contain the purchase id, but no query string and no token.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const config = require('./config');
const selectionConfig = require('../selection/config');
const basketConfig = require('../basket/config');
const { checkoutHeader } = require('./checkoutHeader');
const { PURCHASE_ID_RE, REASON, mintLinkToken, verifyLinkToken } = require('./linkToken');
const { readPreviewCard } = require('./preview');
const cards = require('./cards');
const { hostedOrigins } = require('./hostedUrl');
const { CARD_PAGES_AGAIN_MAX, SHIP_TO_FIELDS, consentToRecord, projectPurchaseView, shippingConsentPending } = require('./view');
const { sanitizeFieldErrors, validateAddress } = require('./shippingAddress');
const { createTokenBucketLimiter } = require('../services/publicReadRateLimit');
const { clientIpFromRequest } = require('../guardrails/gatewayGuardrails');
const { SCENARIOS, createFixtures } = require('./devFixtures');
const browserMemory = require('./browserMemory');

/** What the page that asks can draw, beyond what every version of it could (sent by assets/app.js on every request). */
const PAGE_SHOWS_HEADER = 'X-Agenpas-Shows';
/** On the consent and card-choice writes: the seal of the address that page had DRAWN when the buyer pressed; none when none. */
const PAGE_SHOWN_HEADER = 'X-Agenpas-Shown';

/** The seal of one purchase's address as the backend sent it: keyed, so it says nothing of the address to who has no key, and
 * different for every purchase. Never logged. Its key is derived from the link secret under a label of its own, so a seal is never
 * a link's signature and a signature never a seal. The values are one JSON list: no two addresses, however their words are
 * split over the fields, are the same text. After the secret changes every seal does: the next write is refused once, and the
 * page is drawn with the new one. `email`: part of it once it is shown with the address (AGENPAS_DELIVERY_CHANGE_ENABLED). */
function sealShipTo(secret, purchaseId, raw, ...email) {
  const values = [...SHIP_TO_FIELDS, 'country'].map((k) => (Object.prototype.hasOwnProperty.call(raw, k) ? raw[k] : null));
  const key = crypto.createHmac('sha256', String(secret)).update('agenpas/ship-to-seal/v1').digest();
  return crypto.createHmac('sha256', key).update(JSON.stringify([purchaseId, values, ...email])).digest('hex');
}

/** This read offers the approval beside an address, and the page's write names another one, or none: it was not shown it. */
function shownAnother(req, seal) {
  if (typeof seal !== 'string') return false;
  const shown = Buffer.from(String(req.get(PAGE_SHOWN_HEADER) || ''));
  const now = Buffer.from(seal);
  return shown.length !== now.length || !crypto.timingSafeEqual(shown, now);
}
const { productImageUrlFor } = require('./productImage');
const { pack, sendPacked } = require('./packedAsset');

const ASSET_DIR = path.join(__dirname, 'assets');
const ASSETS = Object.freeze({
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'HankenGrotesk-Variable.woff2': 'font/woff2',
  'agenpaz-lockup-light.svg': 'image/svg+xml',
  'agenpaz-lockup-dark.svg': 'image/svg+xml',
  'agenpaz-mark-light.svg': 'image/svg+xml',
  'agenpaz-mark-dark.svg': 'image/svg+xml',
  // The chat cards' pictures (cards.js), one per step, and the earlier one posted cards still name.
  ...Object.fromEntries(cards.SERVED_FILES.map((file) => [file, 'image/png'])),
  // The Shop sign-in's callback page (the Shop Pay rail, ADR-036): its own small script, never the page app.
  'shop-callback.js': 'text/javascript; charset=utf-8',
});
const ASSET_PATHS = new Set(Object.keys(ASSETS).map((name) => `/agenpas/assets/${name}`));
const LINK_HEADER = 'x-agenpas-link';
const UNAVAILABLE_RETRY_AFTER_SECONDS = 5;
// As long as the page waits between two reads at its quickest (assets/app.js, SOON): each of its reads is a fresh one.
const READ_CACHE_MS = 1000;
const READ_CACHE_MAX_KEYS = 5000;

/** What the read cache keeps of an answer: all of it but the buyer's name, address and email (the top-level `ship_to`,
 * `ship_to_email` and the `ship_to_ref` that names them; nothing else in the body holds them). The same object when there is none. */
const SHIP_TO_MEMBERS = Object.freeze(['ship_to', 'ship_to_email', 'ship_to_ref']);
function keptAnswer(answer) {
  const purchase = answer && answer.purchase;
  if (!purchase || typeof purchase !== 'object' || !SHIP_TO_MEMBERS.some((k) => Object.prototype.hasOwnProperty.call(purchase, k))) return answer;
  return { ...answer, purchase: Object.fromEntries(Object.entries(purchase).filter(([k]) => !SHIP_TO_MEMBERS.includes(k))) };
}
/** The backend's name for the email and address this read carries: every approval takes it back there, whatever our own
 * switches say (docs/agenpas.md, "Ship to"). Null when it sent none. */
const SHIP_TO_REF_RE = /^[0-9a-f]{32}$/;
function shipToRefOf(purchase) {
  return typeof purchase.ship_to_ref === 'string' && SHIP_TO_REF_RE.test(purchase.ship_to_ref) ? purchase.ship_to_ref : null;
}
/** Whether an answer has an address to show at all (a null one has none). */
function hasAddress(answer) {
  const purchase = answer && answer.purchase;
  return Boolean(purchase) && typeof purchase === 'object' && purchase.ship_to !== undefined && purchase.ship_to !== null;
}
// Per link token: a page polls every 1..15 s, so 2/s with a burst of 10 only ever stops a script.
const TOKEN_LIMIT = Object.freeze({ capacity: 10, refillPerSecond: 2 });
// The terms, per link token: at most four steps have some, and a buyer may have to agree again when they changed.
const CONSENT_LIMIT = Object.freeze({ capacity: 10, refillPerSecond: 10 / 60 });
// The address write, per link token: 5 a minute.
const ADDRESS_LIMIT = Object.freeze({ capacity: 5, refillPerSecond: 5 / 60 });
const ADDRESS_BODY_MAX_BYTES = 4096;
/** The change is the whole address; the phone, a region and a postcode may be left out (assets/app.js offers them as optional). */
const SHIP_TO_CHANGE_REQUIRED = Object.freeze(['email', 'firstName', 'lastName', 'addressLine1', 'city', 'country']);
// The image, per link token: a page asks once per load, so a burst of 5 and one every 5 s only ever stops a script.
const IMAGE_LIMIT = Object.freeze({ capacity: 5, refillPerSecond: 1 / 5 });
// An image answer is the image alone: nothing in it may run, load or be framed.
const IMAGE_CSP = "default-src 'none'; sandbox";
const SHIPPING_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}\/shipping-address$/;
const CARD_CHOICE_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}\/card-choice$/;
const SHIP_TO_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}\/ship-to$/;
const CARD_PAGE_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|ap)_[0-9a-f]{24}\/card-page$/;
const SELECTION_API_PATH_RE = /^\/agenpaz\/api\/s\/sel_[0-9a-f]{24}$/;
const SELECTION_PAGE_PATH_RE = /^\/agenpaz\/s\/sel_[0-9a-f]{24}$/;
const SELECTION_ASSET_PATHS = new Set(['/agenpas/assets/select.js', '/agenpas/assets/select.css']);
// The basket page (src/basket/router.js, ADR-035 D7): its API, its page and its two assets.
const BASKET_API_PATH_RE = /^\/agenpaz\/api\/b\/bsk_[0-9a-f]{24}$/;
const BASKET_PAGE_PATH_RE = /^\/agenpaz\/b\/bsk_[0-9a-f]{24}$/;
const BASKET_ASSET_PATHS = new Set(['/agenpas/assets/basket.js', '/agenpas/assets/basket.css']);

// ---- the Shop Pay rail's page steps (pivota-backend ADR-036; config.shopPay) ---------------------------------------
// The sign-in start and the Pay tap carry the buyer's link like every write; the review is a read with the link; the
// callback is reached from Shop's redirect, in a popup that holds no link: its scope is the backend's SIGNED state,
// bound to THIS browser by a `__Host-` cookie set with the start (design D7). Every one exists only while the flag is on.
const SHOP_LOGIN_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|sp)_[0-9a-f]{24}\/shop-login$/;
const SHOP_REVIEW_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|sp)_[0-9a-f]{24}\/shop-review$/;
const SHOP_PAY_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|sp)_[0-9a-f]{24}\/shop-pay$/;
const SHOP_CALLBACK_PAGE_PATH = '/agenpas/oauth/shop/callback';
const SHOP_CALLBACK_API_PATH = '/agenpas/api/oauth/shop/callback';
const SHOP_BINDING_COOKIE = '__Host-agenpas_shop';
const SHOP_BINDING_RE = /^[A-Za-z0-9_-]{43}$/;
// The backend's state lives 10 minutes; the cookie no longer.
const SHOP_BINDING_MAX_AGE_SECONDS = 600;
// Which purchase this browser's sign-in is for: set with the binding (the page's link id), MACed with it, read by the
// callback only. Same lifetime and attributes as the binding.
const SHOP_FOR_COOKIE = '__Host-agenpas_shop_for';
// THE BUYER'S SESSION (review blocker B1): the agent holds the page link too, so the link alone never reads the review
// (the wallet's address and card label) or presses Pay. Only the browser whose Shop sign-in just succeeded gets this
// cookie (the callback's 200), one per purchase, MACed for that purchase with the link secret, HttpOnly, SameSite=Strict.
// It lives as long as the Shop token can (the backend's TOKEN_LIFETIME_SECONDS, 3600): after that no Pay can work anyway.
const SHOP_SESSION_COOKIE_PREFIX = '__Host-agenpas_sp_';
const SHOP_SESSION_MAX_AGE_SECONDS = 3600;
const SHOP_SESSION_VALUE_RE = /^(\d{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const SHOP_FOR_VALUE_RE = /^((?:pp|sp)_[0-9a-f]{24})\.([A-Za-z0-9_-]{43})$/;
const SHOP_STATE_RE = /^[A-Za-z0-9_.-]{1,1024}$/;
const SHOP_CODE_RE = /^[A-Za-z0-9._~+/=-]{1,2048}$/;
const SHOP_OAUTH_ERROR_RE = /^[a-z_]{1,64}$/;
const SHOP_AUTHORIZE_HOSTS = Object.freeze(['accounts.shop.app']);
const SHOP_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const SHOP_TERMS_VERSION_RE = /^[\x21-\x7e](?:[\x20-\x7e]{0,30}[\x21-\x7e])?$/;
const SHOP_LABEL_MAX_CHARS = 128;
// Each tap, review or sign-in costs a live store or Shop call: fewer than a page read.
const SHOP_PAY_LIMIT = Object.freeze({ capacity: 6, refillPerSecond: 6 / 60 });
// The callback's per-binding bucket: a code is used once; a few tries cover a double click.
const SHOP_CALLBACK_LIMIT = Object.freeze({ capacity: 4, refillPerSecond: 4 / 600 });
// The review's ship_to: the wallet's address as the backend reads it through (pivota-backend shop_pay_complete
// _DESTINATION_KEYS). Shown to the link's holder on this page only; never logged, never kept here.
const SHOP_SHIP_TO_KEYS = Object.freeze(['first_name', 'last_name', 'street_address', 'extended_address',
  'address_locality', 'address_region', 'postal_code', 'address_country']);
// The card choice, per link token: one Approve is up to 4 POSTs (the page retries a stale answer three times), and a buyer
// may press again after "Your saved cards changed": 10, refilling 10 a minute, only ever stops a script.
const CARD_CHOICE_LIMIT = Object.freeze({ capacity: 10, refillPerSecond: 10 / 60 });
/** "Use a saved card": one press is up to 7 POSTs (the page asks again while the backend is busy), and none of the card choice's own. */
const SAVED_CARD_LIMIT = Object.freeze({ capacity: 15, refillPerSecond: 15 / 60 });
/** The change of the email and address: a press is up to 4 POSTs, as the card choice's. */
const SHIP_TO_LIMIT = CARD_CHOICE_LIMIT;
/** "Add card again" is sent again while the backend's worker holds the purchase, as the way back to the saved cards is. */
const CARD_PAGE_LIMIT = SAVED_CARD_LIMIT;
const CARD_HANDLE_RE = /^[0-9a-f]{24}$/;

/** The authorize URL the backend minted: https, default port, no credentials, Shop's accounts host only. */
function shopAuthorizeUrlAllowed(url) {
  if (typeof url !== 'string' || url.length > 4096) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.username && !u.password && (u.port === '' || u.port === '443')
    && SHOP_AUTHORIZE_HOSTS.includes(u.hostname.toLowerCase());
}

/** The value of the first cookie of that name this request carries, or null. */
function cookieOf(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return null;
}

/** The binding this browser holds (its `__Host-` cookie), or null. Only the first one of that name counts. */
function shopBindingOf(req) {
  const value = cookieOf(req, SHOP_BINDING_COOKIE);
  return value !== null && SHOP_BINDING_RE.test(value) ? value : null;
}

/** HMAC-SHA256 under the link secret, of a tagged, length-prefixed message (no part can run into the next). */
function shopMac(secret, tag, parts) {
  const h = crypto.createHmac('sha256', secret);
  h.update(tag);
  for (const part of parts) {
    const b = Buffer.from(String(part), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    h.update(len);
    h.update(b);
  }
  return h.digest('base64url');
}

function macEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function setShopForCookie(res, secret, purchaseId, binding) {
  const value = `${purchaseId}.${shopMac(secret, 'agenpas-shop-for/v1', [purchaseId, binding])}`;
  res.append('Set-Cookie', `${SHOP_FOR_COOKIE}=${value}; Path=/; Max-Age=${SHOP_BINDING_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Lax`);
}

function clearShopForCookie(res) {
  res.append('Set-Cookie', `${SHOP_FOR_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
}

/** The purchase this browser's sign-in was started for (the page's link id), if its cookie is the one minted with this
 * binding under this secret; else null. */
function shopForOf(req, secret, binding) {
  const m = SHOP_FOR_VALUE_RE.exec(cookieOf(req, SHOP_FOR_COOKIE) || '');
  if (!m || !secret || !binding) return null;
  return macEqual(m[2], shopMac(secret, 'agenpas-shop-for/v1', [m[1], binding])) ? m[1] : null;
}

/** The buyer's session cookie for this purchase, minted now: `<expires epoch s>.<nonce>.<mac>`. */
function setShopSessionCookie(res, secret, purchaseId, nowMs) {
  const exp = Math.floor(nowMs / 1000) + SHOP_SESSION_MAX_AGE_SECONDS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  const mac = shopMac(secret, 'agenpas-shop-session/v1', [purchaseId, exp, nonce]);
  res.append('Set-Cookie', `${SHOP_SESSION_COOKIE_PREFIX}${purchaseId}=${exp}.${nonce}.${mac}; Path=/; Max-Age=${SHOP_SESSION_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Strict`);
}

/** Whether this request carries the buyer's session for THIS purchase: its own cookie name, its MAC under this
 * secret, not expired. */
function shopSessionOk(req, secret, purchaseId, nowMs) {
  if (!secret || !PURCHASE_ID_RE.test(String(purchaseId || ''))) return false;
  const m = SHOP_SESSION_VALUE_RE.exec(cookieOf(req, `${SHOP_SESSION_COOKIE_PREFIX}${purchaseId}`) || '');
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isSafeInteger(exp) || exp * 1000 <= nowMs) return false;
  return macEqual(m[3], shopMac(secret, 'agenpas-shop-session/v1', [purchaseId, exp, m[2]]));
}

function setShopBindingCookie(res, binding) {
  res.append('Set-Cookie', `${SHOP_BINDING_COOKIE}=${binding}; Path=/; Max-Age=${SHOP_BINDING_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Lax`);
}

function clearShopBindingCookie(res) {
  res.append('Set-Cookie', `${SHOP_BINDING_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
}

const minorOrNull = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);

// An itemized Shop Pay review is authoritative for this buyer and fingerprint.
// Gross shipping is on the review, net shipping in the breakdown. Refuse a
// partial or inconsistent breakdown rather than falling back to a total alone.
const SHOP_PARTS = ['items_minor', 'item_discount_minor', 'shipping_discount_minor',
  'shipping_minor', 'tax_minor', 'fees_minor', 'total_minor'];
function shopPromotionBreakdown(body) {
  const parts = body.promotion_breakdown;
  if (!parts || typeof parts !== 'object' || Array.isArray(parts)
      || Object.keys(parts).length !== SHOP_PARTS.length
      || !SHOP_PARTS.every(k => Object.hasOwn(parts, k) && minorOrNull(parts[k]) !== null)) return null;
  if (parts.items_minor !== body.subtotal_minor || parts.item_discount_minor > parts.items_minor
      || minorOrNull(body.shipping_minor) === null
      || parts.shipping_minor !== body.shipping_minor - parts.shipping_discount_minor
      || parts.tax_minor !== body.tax_minor || parts.total_minor !== body.total_minor
      || parts.items_minor - parts.item_discount_minor + parts.shipping_minor + parts.tax_minor + parts.fees_minor
        !== parts.total_minor) return null;
  return Object.fromEntries(SHOP_PARTS.map(k => [k, parts[k]]));
}

/**
 * The review the page may show, or null when it cannot be trusted whole: the store's money in one ISO currency, the
 * total present, the instrument's label, the fingerprint and terms version the tap must echo, the tap's deadline.
 */
function shopReviewFor(body, nowMs) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const currency = typeof body.currency === 'string' && /^[A-Z]{3}$/.test(body.currency) ? body.currency : null;
  const total = minorOrNull(body.total_minor);
  const label = typeof body.pay_with === 'string' && body.pay_with.length <= SHOP_LABEL_MAX_CHARS
    && /^[^\u0000-\u001f\u007f]+$/.test(body.pay_with) ? body.pay_with : null;
  const fingerprint = typeof body.checkout_fingerprint === 'string' && SHOP_FINGERPRINT_RE.test(body.checkout_fingerprint)
    ? body.checkout_fingerprint : null;
  const terms = typeof body.terms_version === 'string' && SHOP_TERMS_VERSION_RE.test(body.terms_version) ? body.terms_version : null;
  const payBy = typeof body.pay_by === 'string' && Number.isFinite(Date.parse(body.pay_by)) ? new Date(Date.parse(body.pay_by)).toISOString() : null;
  if (!currency || total === null || !label || !fingerprint || !terms) return null;
  const hasBreakdown = Object.hasOwn(body, 'promotion_breakdown');
  const promotion = hasBreakdown && shopPromotionBreakdown(body);
  // An itemized offer must still be usable when the merchant read finishes. Round-trip
  // the backend's UTC timestamp so Date.parse cannot silently fix an invalid day.
  if (hasBreakdown && (!promotion || !payBy || Date.parse(payBy) <= nowMs ||
      (payBy !== body.pay_by && payBy.replace('.000Z', 'Z') !== body.pay_by))) return null;
  const src = body.ship_to && typeof body.ship_to === 'object' && !Array.isArray(body.ship_to) ? body.ship_to : {};
  const shipTo = {};
  for (const key of SHOP_SHIP_TO_KEYS) {
    const v = src[key];
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 200 && !/[\u0000-\u001f\u007f]/.test(v)) shipTo[key] = v.trim();
  }
  const item = body.item && typeof body.item === 'object' && !Array.isArray(body.item) ? body.item : {};
  const text = (v) => (typeof v === 'string' && v.trim() !== '' && v.length <= 300 && !/[\u0000-\u001f\u007f]/.test(v) ? v.trim() : null);
  return {
    currency,
    total_minor: total,
    subtotal_minor: minorOrNull(body.subtotal_minor),
    shipping_minor: minorOrNull(body.shipping_minor),
    tax_minor: minorOrNull(body.tax_minor),
    ...(promotion ? { promotion_breakdown: promotion } : {}),
    item: { name: text(item.name), variant: text(item.variant), quantity: Number.isSafeInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 99 ? item.quantity : null },
    ship_to: shipTo,
    pay_with: label,
    checkout_fingerprint: fingerprint,
    terms_version: terms,
    pay_by: payBy,
  };
}

/** The Pay tap exactly as the page showed it, or null. */
function shopTapOf(sent) {
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return null;
  const keys = Object.keys(sent).sort().join(',');
  if (keys !== 'checkout_fingerprint,currency,instrument_label,terms_version,total_minor') return null;
  if (!Number.isSafeInteger(sent.total_minor) || sent.total_minor < 0) return null;
  if (typeof sent.currency !== 'string' || !/^[A-Z]{3}$/.test(sent.currency)) return null;
  if (typeof sent.instrument_label !== 'string' || sent.instrument_label === '' || sent.instrument_label.length > SHOP_LABEL_MAX_CHARS) return null;
  if (typeof sent.checkout_fingerprint !== 'string' || !SHOP_FINGERPRINT_RE.test(sent.checkout_fingerprint)) return null;
  if (typeof sent.terms_version !== 'string' || !SHOP_TERMS_VERSION_RE.test(sent.terms_version)) return null;
  return {
    total_minor: sent.total_minor, currency: sent.currency, instrument_label: sent.instrument_label,
    checkout_fingerprint: sent.checkout_fingerprint, terms_version: sent.terms_version,
  };
}

/** The Shop Pay rail's POSTs (only while AGENPAS_SHOP_PAY_ENABLED is on). Raw path, exact shapes. */
function isShopPayPost(req, path, env) {
  return req.method === 'POST' && config.shopPay(env) && (SHOP_LOGIN_PATH_RE.test(path) || SHOP_PAY_PATH_RE.test(path)
    || path === SHOP_CALLBACK_API_PATH);
}

/** The Shop Pay rail's GETs (only while AGENPAS_SHOP_PAY_ENABLED is on). */
function isShopPayGet(path, env) {
  return config.shopPay(env) && (SHOP_REVIEW_PATH_RE.test(path) || path === SHOP_CALLBACK_PAGE_PATH);
}

function isJsonContentType(req) {
  return String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * Read a JSON body of at most ADDRESS_BODY_MAX_BYTES ourselves (ahead of the app's 10 MB parser, which then skips a
 * request marked `_body`). Resolves { ok, body } or { ok: false, status, error }. Never logs or returns the body.
 */
function readSmallJsonBody(req) {
  if (req._body) {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(req.body === undefined ? null : req.body));
    } catch {
      return Promise.resolve({ ok: false, status: 400, error: 'invalid_json' });
    }
    return Promise.resolve(size > ADDRESS_BODY_MAX_BYTES ? { ok: false, status: 413, error: 'body_too_large' } : { ok: true, body: req.body });
  }
  if (!isJsonContentType(req)) return Promise.resolve({ ok: false, status: 415, error: 'unsupported_media_type' });
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > ADDRESS_BODY_MAX_BYTES) {
    return Promise.resolve({ ok: false, status: 413, error: 'body_too_large' });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (answer) => {
      if (done) return;
      done = true;
      resolve(answer);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > ADDRESS_BODY_MAX_BYTES) {
        finish({ ok: false, status: 413, error: 'body_too_large' });
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        finish({ ok: false, status: 400, error: 'invalid_json' });
        return;
      }
      req.body = body;
      req._body = true;
      req.agenpasBodyRead = true;
      finish({ ok: true, body });
    });
    req.on('error', () => finish({ ok: false, status: 400, error: 'invalid_body' }));
  });
}
// Per client IP: looser, because many buyers can share one carrier NAT address. A page reads about every two seconds on average
// during a purchase, at its quickest every second: some fifty buyers at once behind one address, on each instance.
const IP_LIMIT = Object.freeze({ capacity: 120, refillPerSecond: 30 });
// Their presses, apart from what their pages read: a press is up to 7 POSTs, and there are a handful in a purchase.
const IP_PRESS_LIMIT = Object.freeze({ capacity: 30, refillPerSecond: 5 });
const RATE_LIMIT_RETRY_AFTER_SECONDS = 2;
const LOG_SAMPLE_PER_MINUTE = 5;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
// The consent POST: its raw path, its body members and their shapes (view.js accepts the same offer shapes).
const CONSENT_POST_PATH_RE = /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}\/consent$/;
const CONSENT_BODY_KEYS = Object.freeze(['step', 'offer_id', 'issued_at']);
// `shipping_address`: the A2A address form is consent-gated too (the owner's decision, 11-20; view.js).
// `wallet_sign_in`: the Shop Pay rail's sign-in (ADR-036). Recorded only when the gateway's own read offers it, which it
// does only while AGENPAS_SHOP_PAY_ENABLED is on (view.js): off, a post naming it is `consent_stale`, nothing written.
const CONSENT_STEPS = new Set(['card_binding', 'approval', 'shipping_address', 'wallet_sign_in']);
const CONSENT_OFFER_ID_RE = /^[A-Za-z0-9+/=_-]{16,128}$/;
const CONSENT_ISSUED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const CONSENT_BODY_LIMIT_BYTES = 1024;

/** The host name of a Host header (no port), lower-cased. */
function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const colon = h.lastIndexOf(':');
  return colon > 0 ? h.slice(0, colon) : h;
}

// NOT a network check: this reads the client-supplied Host header, never the socket. It is one more condition on top
// of the real guards (no managed platform, no production environment, and a loopback AGENPAS_PUBLIC_BASE_URL, which
// is itself accepted only while the fixtures are armed); it only keeps a fixture link from being served under a
// public name by mistake.
function isLoopbackHost(req) {
  return LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host));
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}

function loadAssets() {
  const out = {};
  for (const name of Object.keys(ASSETS)) out[name] = fs.readFileSync(path.join(ASSET_DIR, name));
  // Keep the formatter and its caller in one cached script, including for already-open checkout pages.
  out['app.js'] = Buffer.concat([fs.readFileSync(path.join(ASSET_DIR, 'money.js')), Buffer.from('\n'), out['app.js']]);
  for (const name of Object.keys(out)) if (/\.(?:js|css|svg)$/.test(name)) out[name] = pack(out[name]);
  return out;
}

function contentSecurityPolicy({ embed, hosts }) {
  const frameSrc = embed && hosts.length > 0 ? hostedOrigins(hosts).join(' ') : "'none'";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    `frame-src ${frameSrc}`,
  ].join('; ');
}

function permissionsPolicy({ embed, hosts }) {
  // A passkey prompt inside a framed hosted page needs the permission delegated to that origin; nothing else does.
  const delegated = embed && hosts.length > 0 ? `(${hostedOrigins(hosts).map((o) => `"${o}"`).join(' ')})` : '()';
  return [
    'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()',
    `publickey-credentials-get=${delegated}`, `publickey-credentials-create=${delegated}`,
  ].join(', ');
}

function setCommonHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  // The link token is in the page URL: no Referer may ever carry it to the hosted page or anywhere else.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

function setPageHeaders(res, env) {
  setCommonHeaders(res);
  const policy = { embed: config.embedHostedPages(env), hosts: config.hostedHosts(env) };
  res.setHeader('Content-Security-Policy', contentSecurityPolicy(policy));
  res.setHeader('Permissions-Policy', permissionsPolicy(policy));
  // `same-origin-allow-popups`: whoever opened this window gets no handle on it; ours keeps its handle on the popup (to notice it
  // closing). The hosted page in the popup has our empty frame as its opener (assets/app.js, addOpenerFrame), and browsers
  // refuse it to move or close this window.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
}

function escapeAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Chat clients read this initial HTML without running the buyer's checkout script.
/**
 * `preview`: the link's readable preview (preview.js readPreviewCard), or null. With one, the card's title is the
 * purchase ("shop.example · 2 items · $84.00": iMessage shows the title but never the description) and its picture
 * the step the link opens on; the description repeats that step for apps that show one. Without one, the general
 * card and the general title, and no description.
 */
function checkoutHtml(origin, preview) {
  const title = 'Review your purchase on AgenPaz';
  const card = cards.cardFor(preview ? preview.step : null);
  const image = `${origin}/agenpas/assets/${card.file}`;
  const cardTitle = preview ? preview.summary : title;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<meta property="og:site_name" content="AgenPaz">
<meta property="og:title" content="${escapeAttribute(cardTitle)}">
${preview ? `<meta property="og:description" content="${escapeAttribute(card.headline)}">` : ''}
<meta property="og:image" content="${escapeAttribute(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${escapeAttribute(`${card.headline}. AgenPaz secure checkout, started in chat.`)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/app.css">
<script src="/agenpas/assets/app.js" defer></script>
</head>
<body>
<div class="shell">
${checkoutHeader}
<main id="app" aria-live="polite">
<section class="card"><p class="muted">Loading your purchase…</p></section>
</main>
<noscript><section class="card"><h1>Turn on JavaScript</h1><p>AgenPaz needs JavaScript to show your purchase. Your card details are never entered on this page.</p></section></noscript>
<footer class="foot">You enter your card on our payment partner's page. We do not ask for or keep your card number.</footer>
</div>
</body>
</html>
`;
}

function messageHtml(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>AgenPaz</title>
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/app.css">
</head>
<body>
<div class="shell">
${checkoutHeader}
<main><section class="card"><h1>${title}</h1><p>${body}</p></section></main>
</div>
</body>
</html>
`;
}

// The Shop sign-in's callback page: static, its own script (assets/shop-callback.js) reads the query and posts it.
const SHOP_CALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>Signing in to Shop · AgenPaz</title>
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/app.css">
<script src="/agenpas/assets/shop-callback.js" defer></script>
</head>
<body>
<div class="shell">
${checkoutHeader}
<main id="app" aria-live="polite"><section class="card"><p class="muted">Finishing your Shop sign-in…</p></section></main>
</div>
</body>
</html>
`;

/*
 * What a window of the checkout page shows until the payment partner's page is in it. It must not send a Cross-Origin-Opener-Policy,
 * and the window must be opened with it, not empty: from an empty window opened by a page that sends one (ours does), Safari's engine cuts
 * the window off as soon as the partner's page arrives. `closed` is then true while the buyer is still in it, and our button
 * loads a card page a second time (WebKit, measured 2026-12-24). It holds nothing: no script, no link, no id of a purchase.
 */
const OPENING_PATH = '/agenpaz/opening';
const openingHtml = (words) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Secure page</title>
</head>
<body>${words}</body>
</html>
`;
// The second: between the card page and the approval page, in the same window (assets/app.js, keepForApproval).
const OPENING_PAGES = Object.freeze({
  [OPENING_PATH]: openingHtml('Getting the secure page ready…'),
  [`${OPENING_PATH}/approval`]: openingHtml('Your card was added. Getting your approval ready…'),
});

// Static wording only: nothing from the request is ever interpolated into HTML.
const PAGES = Object.freeze({
  invalid: messageHtml("This link isn't valid", 'Please open the link exactly as the chat gave it to you, or ask the chat for a new one.'),
  unavailable: messageHtml("AgenPaz isn't available right now", 'Please go back to the chat and try again in a little while.'),
});

function firstString(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

/** The request's media type, lower-cased, parameters dropped ('' when none). */
function mediaTypeOf(req) {
  return String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
}

/** The consent POST shape: exactly POST, the flag on, exactly the raw consent path (no decoding, no extras). */
function isConsentPost(req, env) {
  if (req.method !== 'POST' || !config.consentEnabled(env)) return false;
  const raw = rawPathOf(req);
  return !UNSAFE_PATH_RE.test(raw) && CONSENT_POST_PATH_RE.test(raw);
}

// A worker holds the purchase for a moment now and then: the acceptance is sent again, then without the browser.
const BROWSER_BUSY_TRIES = 5;
const BROWSER_BUSY_WAIT_MS = 600;

/** The browser's consent body: exactly {step, offer_id, issued_at}, each well formed; else null. On the card step also
 * `remember` (true / false), what the buyer left the notice on. On the approval also `also: 'card_binding'`: the page
 * worded its one agreement for a new card too. On the card step also `card_network`: the kind of card they pressed. */
function consentBodyOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body).filter((k) => k !== 'remember' && k !== 'also' && k !== 'card_network');
  if ('also' in body && (body.also !== 'card_binding' || body.step !== 'approval')) return null;
  if ('remember' in body && (typeof body.remember !== 'boolean' || body.step !== 'card_binding')) return null;
  if ('card_network' in body && (!isCardNetwork(body.card_network) || body.step !== 'card_binding')) return null;
  if (keys.length !== CONSENT_BODY_KEYS.length || !CONSENT_BODY_KEYS.every((k) => keys.includes(k))) return null;
  const { step, offer_id: offerId, issued_at: issuedAt } = body;
  if (!CONSENT_STEPS.has(step)) return null;
  if (typeof offerId !== 'string' || !CONSENT_OFFER_ID_RE.test(offerId)) return null;
  if (typeof issuedAt !== 'string' || !CONSENT_ISSUED_AT_RE.test(issuedAt)) return null;
  return {
    step, offer_id: offerId, issued_at: issuedAt,
    ...('remember' in body ? { remember: body.remember } : {}), ...('also' in body ? { also: body.also } : {}),
    ...('card_network' in body ? { card_network: body.card_network } : {}),
  };
}

function isCardNetwork(value) {
  return typeof value === 'string' && /^[a-z]{2,24}$/.test(value);
}
/** The view this page shows offers a button for this kind of card. */
function offersNetwork(view, network) {
  return Array.isArray(view.card_networks) && view.card_networks.some((n) => n.network === network);
}

/**
 * @param {{
 *   reader: { read: (claims) => Promise<object> },   the backend reader (purchaseReader.js)
 *   logger?: object,
 *   env?: object,                                     tests only; defaults to process.env, read per request
 *   now?: () => number,                               tests only
 *   dropLater?: (fn, ms) => void,                     tests only: the timer that empties the read cache
 *   readCache?: Map,                                  tests only: the read cache itself
 *   consentWriter?: { record: (claims, consent) => Promise<object> },  the backend consent write (purchaseReader.js)
 *   busyWait?: (ms) => Promise<void>,                 tests only: the pause before an acceptance is sent again, or a poll that came too soon
 *   fixtureReader?: { read: Function },               tests only
 *   fixtureConsentWriter?: { record: Function },      tests only
 *   imageFetcher?: { get: (url) => Promise<object> },  the product image fetch (productImage.js; src/server.js wires it)
 *   limits?: { token?: object, ip?: object },         tests only: token bucket options (`ip`: of the reads' and the presses' bucket)
 * }} deps
 */
function createAgenpasRouter(deps = {}) {
  const envOf = () => deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  // A timer that never keeps the process alive (tests pass their own).
  const dropLater = typeof deps.dropLater === 'function' ? deps.dropLater : (fn, ms) => { setTimeout(fn, ms).unref(); };
  const logger = deps.logger && typeof deps.logger.info === 'function' ? deps.logger : null;
  const backendReader = deps.reader;
  const backendConsentWriter = deps.consentWriter;
  const fixtures = createFixtures({ now });
  const fixtureReader = deps.fixtureReader || fixtures.reader;
  const fixtureConsentWriter = deps.fixtureConsentWriter || fixtures.consentWriter;
  const busyWait = deps.busyWait || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  const fixtureShopPay = deps.fixtureShopPay || fixtures.shopPay;
  let assets = null;

  function log(level, fields) {
    if (!logger) return;
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.info;
    try {
      fn.call(logger, { event: 'agenpas', ...fields }, 'agenpas');
    } catch {
      // never changes the answer
    }
  }

  // Fixtures only on a dev machine AND on a loopback Host: a deploy that somehow armed the flag still never serves them.
  function fixturesFor(req, env) {
    return config.devFixturesEnabled(env) && isLoopbackHost(req);
  }

  const limits = deps.limits || {};
  const tokenBuckets = createTokenBucketLimiter({ ...TOKEN_LIMIT, ...(limits.token || {}), now });
  const consentBuckets = createTokenBucketLimiter({ ...CONSENT_LIMIT, ...(limits.consent || {}), now });
  const addressBuckets = createTokenBucketLimiter({ ...ADDRESS_LIMIT, ...(limits.address || {}), now });
  const cardChoiceBuckets = createTokenBucketLimiter({ ...CARD_CHOICE_LIMIT, ...(limits.cardChoice || {}), now });
  const savedCardBuckets = createTokenBucketLimiter({ ...SAVED_CARD_LIMIT, ...(limits.savedCard || {}), now });
  const shipToBuckets = createTokenBucketLimiter({ ...SHIP_TO_LIMIT, ...(limits.shipTo || {}), now });
  const cardPageBuckets = createTokenBucketLimiter({ ...CARD_PAGE_LIMIT, ...(limits.cardPage || {}), now });
  const shopPayBuckets = createTokenBucketLimiter({ ...SHOP_PAY_LIMIT, ...(limits.shopPay || {}), now });
  const shopCallbackBuckets = createTokenBucketLimiter({ ...SHOP_CALLBACK_LIMIT, ...(limits.shopCallback || {}), now });
  // The Shop Pay rail's backend calls (shopPay.js). None, and every Shop Pay route answers 503 unavailable.
  const shopPayClient = deps.shopPay && typeof deps.shopPay.pay === 'function' ? deps.shopPay : null;
  const ipBuckets = createTokenBucketLimiter({ ...IP_LIMIT, ...(limits.ip || {}), now });
  const ipPressBuckets = createTokenBucketLimiter({ ...IP_PRESS_LIMIT, ...(limits.ip || {}), now });
  const imageBuckets = createTokenBucketLimiter({ ...IMAGE_LIMIT, ...(limits.image || {}), now });
  const imageFetcher = deps.imageFetcher && typeof deps.imageFetcher.get === 'function' ? deps.imageFetcher : null;

  // SAMPLED refusal logs: the first few per reason per minute, then one line carrying how many were not logged.
  const sampled = new Map();
  function logRefusal(fields) {
    const key = `${fields.surface}:${fields.reason}`;
    const t = now();
    let entry = sampled.get(key);
    if (!entry || t - entry.windowStart >= 60_000) {
      if (entry && entry.suppressed > 0) log('info', { ...fields, outcome: 'refused_suppressed', suppressed: entry.suppressed });
      entry = { windowStart: t, logged: 0, suppressed: 0 };
      sampled.set(key, entry);
    }
    if (entry.logged < LOG_SAMPLE_PER_MINUTE) {
      entry.logged += 1;
      log('info', { ...fields, outcome: 'refused' });
    } else {
      entry.suppressed += 1;
    }
  }

  // SINGLE-FLIGHT + SHORT CACHE per (reader, agent id, purchase id). Every answer (unavailable included) is kept
  // for READ_CACHE_MS: during a backend outage pollers wait on one read instead of each sending their own.
  const reads = deps.readCache instanceof Map ? deps.readCache : new Map();
  // With the address shown, per buyer too: the backend answers only the buyer its link names, and a read under way is shared.
  const readKey = (claims, fixture) => `${fixture ? 'fx' : 'be'}|${claims.agentId}|${claims.purchaseId}${config.shipTo(envOf()) ? `|${claims.userRef}` : ''}`;
  // After a recorded consent the next poll must see the backend's new answer (the hosted page), not a cached one.
  function forgetRead(claims, fixture) {
    reads.delete(readKey(claims, fixture));
  }
  // `wantsAddress`: the caller shows or requires the buyer's address. It is NEVER in this map: the answer is kept without it
  // (`keptAnswer`), and a kept answer that had one is no hit for such a caller, who reads afresh (or joins a read under way).
  // Polls that want it get one such read per purchase per READ_CACHE_MS between them, counted from that read's start; a faster
  // ask is `throttled`: `wait` until the next (the route waits, once). One page never asks faster: it waits a second after the
  // answer. Two open pages of one link do, and then share each read. A POST's own read is not a poll (each
  // has its own bucket) and never delays the poll that follows it. Nor does the poll of a page that draws no address (it does
  // not want it), or of a purchase whose address is null. `fresh`: never a kept answer, never one under way (a write judges
  // what the buyer saw against the purchase as it is now).
  function readOnce(reader, claims, fixture, { wantsAddress = false, poll = false, fresh = false, onShared } = {}) {
    const key = readKey(claims, fixture);
    const t = now();
    const hit = reads.get(key);
    if (hit && !fresh && (hit.pending || (t - hit.at < READ_CACHE_MS && !(wantsAddress && hit.hadAddress)))) {
      if (onShared) onShared(Math.max(0, t - hit.startedAt));
      return hit.promise;
    }
    if (poll && wantsAddress && hit && hit.hadAddress && t - hit.polledAt < READ_CACHE_MS) {
      return Promise.resolve({ kind: 'throttled', wait: hit.polledAt + READ_CACHE_MS - t });
    }
    if (reads.size >= READ_CACHE_MAX_KEYS) {
      for (const [k, v] of reads) if (!v.pending && t - v.at >= READ_CACHE_MS) reads.delete(k);
      if (reads.size >= READ_CACHE_MAX_KEYS) reads.clear();
    }
    const entry = { pending: true, startedAt: t, at: t, promise: null, hadAddress: false, polledAt: poll && wantsAddress ? t : hit ? hit.polledAt : -Infinity };
    const reading = (async () => {
      try {
        return reader && typeof reader.read === 'function' ? await reader.read(claims) : { kind: 'unavailable', code: 'no_reader' };
      } catch {
        return { kind: 'unavailable', code: 'threw' };
      }
    })();
    entry.promise = reading;
    // First in line when the read settles, so nothing ever finds a settled entry that still has the whole answer.
    reading.then((answer) => {
      entry.hadAddress = hasAddress(answer);
      entry.promise = Promise.resolve(keptAnswer(answer));
      entry.pending = false;
      entry.at = now();
      // Not only stale after READ_CACHE_MS: gone. An entry nobody asks for again would otherwise stay until the map is full.
      dropLater(() => { if (reads.get(key) === entry) reads.delete(key); }, READ_CACHE_MS);
    });
    reads.set(key, entry);
    return reading;
  }

  function tooMany(res, surface, reason) {
    logRefusal({ surface, reason });
    res.setHeader('Retry-After', String(RATE_LIMIT_RETRY_AFTER_SECONDS));
    return res.status(429).json({ error: 'rate_limited', retry_after_seconds: RATE_LIMIT_RETRY_AFTER_SECONDS });
  }

  const router = express.Router({ caseSensitive: true, strict: false });

  // THE GATE. Off, no public base URL, another host, or not GET/HEAD: not ours, exactly as before. The one exception
  // is the consent POST, and only while AGENPAS_CONSENT_ENABLED is on (isConsentPost).
  router.use((req, res, next) => {
    // `/agenpaz/p/` is the buyer's page under its buyer-facing spelling; only that: the picker's /agenpaz/ routes
    // (src/selection/router.js) are not this router's. And OPENING_PATH.
    const p = String(req.path || '');
    if (!p.startsWith('/agenpas/') && !p.startsWith('/agenpaz/p/') && !Object.hasOwn(OPENING_PAGES, p)) return next('router');
    const env = envOf();
    if (!config.isEnabled(env)) return next('router');
    const addressPost = req.method === 'POST' && SHIPPING_PATH_RE.test(req.path) && config.collectShipping(env);
    const cardChoicePost = req.method === 'POST' && CARD_CHOICE_PATH_RE.test(req.path) && config.cardPicker(env);
    const shipToPost = req.method === 'POST' && SHIP_TO_PATH_RE.test(req.path) && config.deliveryChange(env);
    const cardPagePost = req.method === 'POST' && CARD_PAGE_PATH_RE.test(req.path);
    if (req.method !== 'GET' && req.method !== 'HEAD' && !addressPost && !cardChoicePost && !shipToPost && !cardPagePost && !isConsentPost(req, env)
      && !isShopPayPost(req, req.path, env)) {
      return next('router');
    }
    if (!isAgenpasOrigin(req, env)) return next('router');
    return next();
  });

  function verify(token, purchaseId) {
    const env = envOf();
    const secret = config.linkSecret(env);
    if (!secret) return { ok: false, reason: REASON.noSecret };
    return verifyLinkToken(token, { purchaseId, aud: config.publicBaseUrl(env), secret, now: now() });
  }

  router.get('/agenpas/assets/:name', (req, res, next) => {
    const type = Object.prototype.hasOwnProperty.call(ASSETS, req.params.name) ? ASSETS[req.params.name] : null;
    if (!type) return next('router');
    if (!assets) assets = loadAssets();
    setCommonHeaders(res);
    if (cards.SERVED_FILES.includes(req.params.name)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Content-Type', type);
    const file = assets[req.params.name];
    return Buffer.isBuffer(file) ? res.status(200).send(file) : sendPacked(req, res, file);
  });

  router.get(Object.keys(OPENING_PAGES), (req, res) => {
    setCommonHeaders(res);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Content-Security-Policy', HOST_REFUSAL_CSP);
    return res.status(200).type('html').send(OPENING_PAGES[req.path]);
  });

  router.get(['/agenpaz/p/:purchaseId', '/agenpas/p/:purchaseId'], (req, res) => {
    const env = envOf();
    setPageHeaders(res, env);
    res.type('html');
    const purchaseId = req.params.purchaseId;
    if (!PURCHASE_ID_RE.test(purchaseId)) {
      logRefusal({ surface: 'page', reason: 'bad_purchase_id' });
      return res.status(404).send(PAGES.invalid);
    }
    // No secret: no link can be valid, so say so without loading the app.
    const secret = config.linkSecret(env);
    if (!secret) {
      logRefusal({ surface: 'page', reason: REASON.noSecret });
      return res.status(503).send(PAGES.unavailable);
    }
    const origin = config.publicBaseUrl(env);
    const preview = readPreviewCard({ token: req.query.preview, purchaseId, aud: origin, secret, now: now() });
    return res.status(200).send(checkoutHtml(origin, preview));
  });

  const drawsShipTo = (req) => req.get(PAGE_SHOWS_HEADER) === 'ship-to';

  /** The view for THIS request (browserMemory.js): saved cards only for the browser they belong to, the card step's notice,
   * and the hand-over the page's own "another browser" link carries. Without a named browser and with the flag off: `view`. */
  function forBrowser(view, purchase, env, claims, req) {
    const buyer = browserMemory.buyerOf(cookieOf(req, browserMemory.COOKIE));
    const secret = config.linkSecret(env);
    const out = purchase.browser_buyer !== undefined && !browserMemory.holds({
      purchase, buyer, handed: firstString(req.headers[browserMemory.HANDOVER_HEADER]), mac: shopMac, macEqual, secret, claims,
    }) ? browserMemory.withoutCards(view) : view;
    if (!config.browserMemory(env)) return out;
    const offered = purchase.browser_memory === true && out.screen === 'add_card' && out.consent && out.consent.step === 'card_binding';
    const handed = buyer && !out.terminal ? browserMemory.handover(shopMac, secret, claims, buyer) : null;
    return { ...out, ...(offered ? { browser_memory: buyer ? 'known' : 'new' } : {}), ...(handed ? { browser_handover: handed } : {}) };
  }

  /** `req`: the page's own request, which says whether that page draws the address ("Ship to"). */
  function viewOptions(env, purchaseId, claims, req) {
    return {
      purchaseId,
      // The environment's switches (hosted hosts, shipping, consent, card picker, Shop Pay, the hold): the same ones
      // the chat card reads (config.viewFlags), so a new link's card names the screen this page shows.
      ...config.viewFlags(env),
      now: now(),
      linkExpiresAt: claims.exp,
      linkTtlMinutes: Math.max(1, Math.floor((claims.exp - claims.iat) / 60)),
      ...(config.shipTo(env) ? { shipTo: true, pageShowsShipTo: drawsShipTo(req), sealShipTo: (raw, ...email) => sealShipTo(config.linkSecret(env), purchaseId, raw, ...email) } : {}),
    };
  }

  router.get('/agenpas/api/p/:purchaseId', async (req, res) => {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    // The IP bucket first, before any token work: it is the one valve a caller cannot multiply by minting garbage.
    if (!ipBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, 'api', 'rate_limited_ip');
    if (!PURCHASE_ID_RE.test(purchaseId)) {
      logRefusal({ surface: 'api', reason: 'bad_purchase_id' });
      return res.status(404).json({ error: 'link_invalid' });
    }
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface: 'api', reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) return res.status(503).json({ error: 'unavailable' });
      if (verdict.reason === REASON.expired) {
        return res.status(410).json({ error: 'link_expired', link_ttl_minutes: config.linkTtlMinutes(env) });
      }
      return res.status(404).json({ error: 'link_invalid' });
    }
    if (!tokenBuckets.allow(`t:${digest(token)}`)) return tooMany(res, 'api', 'rate_limited_token');
    const fixture = fixturesFor(req, env);
    let sharedAgeMs = null;
    const poll = () => readOnce(fixture ? fixtureReader : backendReader, verdict.claims, fixture, {
      wantsAddress: config.shipTo(env) && drawsShipTo(req), poll: true, onShared(age) { sharedAgeMs = age; },
    });
    let answer = await poll();
    if (answer && answer.kind === 'throttled') {
      await busyWait(answer.wait + 5); // a timer may end a moment early
      answer = await poll();
    }
    if (answer && answer.kind === 'throttled') return tooMany(res, 'api', 'rate_limited_address');
    if (answer && answer.kind === 'accepted') {
      // Authorize only this GET, after any shared read resolves. A cookie
      // must never change the cached purchase or a subsequent bearer's view.
      const options = viewOptions(env, purchaseId, verdict.claims, req);
      if (options.shopPay && answer.purchase?.rail === 'shop_pay' &&
          shopSessionOk(req, config.linkSecret(env), purchaseId, options.now)) {
        options.shopSessionPurchaseId = purchaseId;
      }
      const view = forBrowser(projectPurchaseView(answer.purchase, options), answer.purchase, env, verdict.claims, req);
      // Another instance may have accepted Pay after this read began. Give the page
      // only the age at poll start, including time spent in flight before the poll.
      if (view.screen === 'shop_pay_review' && sharedAgeMs !== null) {
        res.setHeader('X-Agenpas-Review-Age-Ms', String(sharedAgeMs));
      }
      log('info', { surface: 'api', outcome: 'served', state: view.state, screen: view.screen });
      return res.status(200).json(view);
    }
    if (answer && answer.kind === 'not_found') {
      log('info', { surface: 'api', outcome: 'not_found' });
      return res.status(404).json({ error: 'not_found' });
    }
    log('warn', { surface: 'api', outcome: 'unavailable', reason: (answer && typeof answer.code === 'string' && answer.code) || 'unknown' });
    res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
  });

  /*
   * THE PRODUCT IMAGE (productImage.js). Same gates as the read (IP bucket first, the link token in X-Agenpas-Link
   * only, its own per-token bucket), then the SAME single-flight read: the URL is the one the backend names for this
   * purchase, re-checked here. The request carries no URL and none is ever taken from it. Every failure is one
   * answer, 404 no_image: the page then simply shows no image.
   */
  router.get('/agenpas/api/p/:purchaseId/image', async (req, res) => {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    if (!ipBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, 'image', 'rate_limited_ip');
    if (!PURCHASE_ID_RE.test(purchaseId)) {
      logRefusal({ surface: 'image', reason: 'bad_purchase_id' });
      return res.status(404).json({ error: 'link_invalid' });
    }
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface: 'image', reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) return res.status(503).json({ error: 'unavailable' });
      if (verdict.reason === REASON.expired) return res.status(410).json({ error: 'link_expired' });
      return res.status(404).json({ error: 'link_invalid' });
    }
    if (!imageBuckets.allow(`t:${digest(token)}`)) return tooMany(res, 'image', 'rate_limited_token');
    const fixture = fixturesFor(req, env);
    const answer = await readOnce(fixture ? fixtureReader : backendReader, verdict.claims, fixture);
    const url = answer && answer.kind === 'accepted' && answer.purchase ? productImageUrlFor(answer.purchase.product_image_url) : null;
    if (!url || !imageFetcher) {
      logRefusal({ surface: 'image', reason: !url ? 'no_image_url' : 'no_fetcher' });
      return res.status(404).json({ error: 'no_image' });
    }
    let image;
    try {
      image = await imageFetcher.get(url);
    } catch {
      image = { ok: false, reason: 'threw' };
    }
    if (!image || !image.ok) {
      logRefusal({ surface: 'image', reason: (image && image.reason) || 'unknown' });
      return res.status(404).json({ error: 'no_image' });
    }
    log('info', { surface: 'image', outcome: 'served', type: image.type });
    res.setHeader('Content-Security-Policy', IMAGE_CSP);
    res.setHeader('Content-Type', image.type);
    return res.status(200).send(image.body);
  });

  /*
   * THE ADDRESS WRITE (AGENPAS_COLLECT_SHIPPING; docs/agenpas.md, "Shipping address"). JSON only (415), at most 4 KB
   * (413), the link token in X-Agenpas-Link only (a header no cross-site form can send), 5 a minute per link (429) on
   * top of the IP bucket. The address goes to the backend and nowhere else: no log line, no error message and no
   * refusal carries any of it (field errors are codes).
   */
  router.post('/agenpas/api/p/:purchaseId/shipping-address', async (req, res) => {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    if (!ipPressBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, 'address', 'rate_limited_ip');
    if (!PURCHASE_ID_RE.test(purchaseId)) return res.status(404).json({ error: 'link_invalid' });
    if (!req._body && !isJsonContentType(req)) {
      logRefusal({ surface: 'address', reason: 'unsupported_media_type' });
      return res.status(415).json({ error: 'unsupported_media_type' });
    }
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface: 'address', reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) return res.status(503).json({ error: 'unavailable' });
      if (verdict.reason === REASON.expired) return res.status(410).json({ error: 'link_expired', link_ttl_minutes: config.linkTtlMinutes(env) });
      return res.status(404).json({ error: 'link_invalid' });
    }
    if (!addressBuckets.allow(`a:${digest(token)}`)) return tooMany(res, 'address', 'rate_limited_token');
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) {
      logRefusal({ surface: 'address', reason: parsed.error });
      return res.status(parsed.status).json({ error: parsed.error });
    }
    const fixture = fixturesFor(req, env);
    const reader = fixture ? fixtureReader : backendReader;
    // A FRESH read (never the read cache: a read cached on this instance before a consent recorded elsewhere must not
    // send the buyer back to the terms), and what it shows decides: the address goes on ONLY when the page would show
    // the form (A2A, the shipping step, its consent satisfied or not gated, not held, not placing).
    forgetRead(verdict.claims, fixture);
    const current = await readOnce(reader, verdict.claims, fixture);
    if (!current || (current.kind !== 'accepted' && current.kind !== 'not_found')) {
      res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
    }
    if (current.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    // The form is consent-gated and the buyer has not accepted yet (the gateway's own read says so): nothing is sent
    // on, and the page goes back to the terms. What the buyer typed stays on their page (app.js).
    const hold = config.urlPurchaseEnabled(env) ? { reconciliationHold: true } : {};
    if (shippingConsentPending(current.purchase, { purchaseId, now: now(), collectShipping: true, ...hold })) {
      logRefusal({ surface: 'address', reason: 'consent_required' });
      return res.status(409).json({ error: 'consent_required' });
    }
    const projected = projectPurchaseView(current.purchase, { purchaseId, now: now(), collectShipping: true, ...hold });
    const request = projected.screen === 'shipping_address' && projected.address_request ? projected.address_request : null;
    if (!request) {
      // No form on the gateway's own read (held, placing or later, the rp_ rail, an unsatisfied shipping block, the
      // address already given): nothing is sent on.
      logRefusal({ surface: 'address', reason: 'not_requested' });
      return res.status(409).json({ error: 'address_not_requested' });
    }
    const checked = validateAddress(parsed.body, { required: request.fields_missing, country: request.country });
    if (!checked.ok) {
      logRefusal({ surface: 'address', reason: 'invalid_address' });
      return res.status(422).json({ error: 'invalid_address', field_errors: checked.field_errors });
    }
    let answer;
    try {
      answer = reader && typeof reader.submitShippingAddress === 'function'
        ? await reader.submitShippingAddress(verdict.claims, checked.value)
        : { kind: 'unavailable', code: 'no_writer' };
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    // Whatever happened, the next poll reads afresh.
    forgetRead(verdict.claims, fixture);
    if (answer && answer.kind === 'accepted') {
      const view = projectPurchaseView(answer.purchase, viewOptions(env, purchaseId, verdict.claims, req));
      log('info', { surface: 'address', outcome: 'accepted', state: view.state, screen: view.screen });
      return res.status(200).json(view);
    }
    if (answer && answer.kind === 'invalid') {
      logRefusal({ surface: 'address', reason: 'backend_invalid' });
      // Codes only, whatever the writer handed back: never a value the buyer typed.
      return res.status(422).json({ error: 'invalid_address', field_errors: sanitizeFieldErrors(answer.field_errors) });
    }
    if (answer && answer.kind === 'consent_required') {
      // The backend's own gate (the consent is not on record there): the same answer as ours above.
      logRefusal({ surface: 'address', reason: 'backend_consent_required' });
      return res.status(409).json({ error: 'consent_required' });
    }
    if (answer && answer.kind === 'not_taken') {
      // Any other 409 from the backend (collection turned off while the page was open, ...): not taken here any more.
      logRefusal({ surface: 'address', reason: 'not_taken' });
      return res.status(409).json({ error: 'address_not_taken' });
    }
    if (answer && answer.kind === 'conflict') {
      logRefusal({ surface: 'address', reason: 'already_set' });
      return res.status(409).json({ error: 'address_already_set' });
    }
    if (answer && answer.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    log('warn', { surface: 'address', outcome: 'unavailable', reason: (answer && typeof answer.code === 'string' && answer.code) || 'unknown' });
    res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
  });

  /*
   * THE CARD CHOICE (AGENPAS_CARD_PICKER_ENABLED; docs/agenpas.md, "Card choice"). JSON only (415), at most 4 KB (413),
   * exactly {handle}, the link token in X-Agenpas-Link only (a header no cross-site form can send), 5 a minute per link
   * (429) on top of the IP bucket. The handle goes on ONLY when the gateway's own fresh read shows the choice screen
   * with that card: the backend then records it with a compare-and-swap of its own, and the token is asked for on it.
   * {saved_card: true}, the way back from "Add a new card", chooses no card: the backend decides in one statement, and answers
   * a repeat as the first, so the page may send it again. It is stopped here only when the cards are another browser's.
   */
  router.post('/agenpas/api/p/:purchaseId/card-choice', async (req, res) => {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    if (!ipPressBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, 'card_choice', 'rate_limited_ip');
    if (!PURCHASE_ID_RE.test(purchaseId)) return res.status(404).json({ error: 'link_invalid' });
    // The consent POST's cross-site defence (the card cannot be changed once its token exists): the exact public Origin,
    // and Sec-Fetch-Site same-origin when sent. A holder of the link with a script of its own can still send it, as for
    // the consent (docs/agenpas.md): the backend's own checks, and the passkey on the partner's page, are the rest.
    if (firstString(req.headers.origin) !== config.publicBaseUrl(env)) {
      logRefusal({ surface: 'card_choice', reason: 'origin' });
      return res.status(403).json({ error: 'forbidden' });
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && firstString(fetchSite) !== 'same-origin') {
      logRefusal({ surface: 'card_choice', reason: 'sec_fetch_site' });
      return res.status(403).json({ error: 'forbidden' });
    }
    if (!req._body && !isJsonContentType(req)) {
      logRefusal({ surface: 'card_choice', reason: 'unsupported_media_type' });
      return res.status(415).json({ error: 'unsupported_media_type' });
    }
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface: 'card_choice', reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) return res.status(503).json({ error: 'unavailable' });
      if (verdict.reason === REASON.expired) return res.status(410).json({ error: 'link_expired', link_ttl_minutes: config.linkTtlMinutes(env) });
      return res.status(404).json({ error: 'link_invalid' });
    }
    const parsed = await readSmallJsonBody(req);
    const sent = parsed.ok ? parsed.body : null;
    const single = sent && typeof sent === 'object' && !Array.isArray(sent) && Object.keys(sent).length === 1;
    const savedCard = Boolean(single && sent.saved_card === true);
    if (!(savedCard ? savedCardBuckets : cardChoiceBuckets).allow(`c:${digest(token)}`)) return tooMany(res, 'card_choice', 'rate_limited_token');
    if (!parsed.ok) {
      logRefusal({ surface: 'card_choice', reason: parsed.error });
      return res.status(parsed.status).json({ error: parsed.error });
    }
    const handle = single && typeof sent.handle === 'string' && CARD_HANDLE_RE.test(sent.handle) ? sent.handle : null;
    // Or exactly {new_card: true}: the buyer chose "Add a new card" (the backend then opens the card page).
    // With the kind of card beside it where the page asked which: {new_card: true, card_network: "visa"}.
    const kindSent = Boolean(sent && typeof sent === 'object' && !Array.isArray(sent) && Object.keys(sent).length === 2
      && sent.new_card === true && isCardNetwork(sent.card_network));
    const newCard = (single && sent.new_card === true) || kindSent;
    if (!handle && !newCard && !savedCard) {
      logRefusal({ surface: 'card_choice', reason: 'invalid_card_choice' });
      return res.status(400).json({ error: 'invalid_card_choice' });
    }
    const fixture = fixturesFor(req, env);
    const reader = fixture ? fixtureReader : backendReader;
    // A FRESH read (never the read cache), and what it shows decides: the card goes on ONLY when the page would show the
    // choice with that card on it (the flag on, A2A, locking, not held, not confirmed by another card).
    forgetRead(verdict.claims, fixture);
    const current = await readOnce(reader, verdict.claims, fixture, { wantsAddress: config.shipTo(env), fresh: config.shipTo(env) });
    if (!current || (current.kind !== 'accepted' && current.kind !== 'not_found')) {
      res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
    }
    if (current.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    const projected = forBrowser(projectPurchaseView(current.purchase, viewOptions(env, purchaseId, verdict.claims, req)),
      current.purchase, env, verdict.claims, req);
    const choice = projected.screen === 'choose_card' ? projected.card_choice : null;
    const card = choice && handle ? choice.cards.find((c) => c.handle === handle) : null;
    // A new card: only while the choice is open (or already asked for); a saved card: only one the read offers (a
    // confirmed choice: only its own card again), never after a new card was asked for.
    // Back to the saved cards: unless the read offers it and the page may not show it (the cards are another browser's).
    const offered = savedCard ? projected.can_use_saved_card === true || current.purchase.can_use_saved_card !== true
      : newCard
      ? Boolean(choice && !choice.confirmed && !choice.new_card_spent
        && (!kindSent || choice.new_card || offersNetwork(projected, sent.card_network)))
      : Boolean(card && !choice.new_card && (!choice.confirmed || card.selected));
    if (!offered) {
      logRefusal({ surface: 'card_choice', reason: 'not_offered' });
      return res.status(409).json({ error: 'card_choice_not_offered' });
    }
    // The address beside the choice must be the one this page had drawn when the buyer pressed: nothing is sent on.
    if (!savedCard && shownAnother(req, projected.ship_to_seal)) {
      logRefusal({ surface: 'card_choice', reason: 'address_changed' });
      return res.status(409).json({ error: 'address_changed' });
    }
    // The approval terms first (the backend refuses the card without them): nothing is sent on.
    if (!savedCard && choice.consent_pending) {
      logRefusal({ surface: 'card_choice', reason: 'consent_required' });
      return res.status(409).json({ error: 'consent_required' });
    }
    let answer;
    try {
      answer = reader && typeof reader.submitCardChoice === 'function'
        ? await reader.submitCardChoice(verdict.claims, savedCard ? { savedCard: true } : newCard ? { newCard: true, ...(kindSent ? { cardNetwork: sent.card_network } : {}) } : handle,
          savedCard ? null : shipToRefOf(current.purchase))
        : { kind: 'unavailable', code: 'no_writer' };
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    // Whatever happened, the next poll reads afresh.
    forgetRead(verdict.claims, fixture);
    if (answer && answer.kind === 'accepted') {
      const view = forBrowser(projectPurchaseView(answer.purchase, viewOptions(env, purchaseId, verdict.claims, req)),
        answer.purchase, env, verdict.claims, req);
      log('info', { surface: 'card_choice', outcome: 'accepted', state: view.state, screen: view.screen });
      return res.status(200).json(view);
    }
    if (answer && answer.kind === 'stale') {
      logRefusal({ surface: 'card_choice', reason: 'stale' });
      return res.status(409).json({ error: 'card_choice_stale' });
    }
    if (answer && answer.kind === 'consent_required') {
      logRefusal({ surface: 'card_choice', reason: 'backend_consent_required' });
      return res.status(409).json({ error: 'consent_required' });
    }
    if (answer && (answer.kind === 'busy' || answer.kind === 'new_card_added')) {
      logRefusal({ surface: 'card_choice', reason: answer.kind });
      return res.status(409).json({ error: answer.kind === 'busy' ? 'purchase_busy' : answer.kind });
    }
    if (answer && answer.kind === 'ship_to_changed') {
      // Changed between our read and the backend's write (another tab): the page reads again and shows what is there now.
      logRefusal({ surface: 'card_choice', reason: 'backend_ship_to_changed' });
      return res.status(409).json({ error: 'address_changed' });
    }
    if (answer && answer.kind === 'closed') {
      logRefusal({ surface: 'card_choice', reason: 'closed' });
      return res.status(409).json({ error: 'card_choice_closed' });
    }
    if (answer && answer.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    log('warn', { surface: 'card_choice', outcome: 'unavailable', reason: (answer && typeof answer.code === 'string' && answer.code) || 'unknown' });
    res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
  });

  /*
   * THE CHANGE OF THE EMAIL AND ADDRESS (AGENPAS_DELIVERY_CHANGE_ENABLED; docs/agenpas.md, "Ship to"). The card choice's
   * checks (linkGate), the address write's body. It goes on ONLY when our own fresh read offers it beside the very details this
   * page had drawn when the buyer opened the form, and with that read's `ship_to_ref`: the backend compares it again under the
   * purchase's lock. What the buyer typed goes to the backend and nowhere else: field errors are codes.
   */
  router.post('/agenpas/api/p/:purchaseId/ship-to', async (req, res) => {
    const surface = 'ship_to';
    const claims = linkGate(req, res, surface, { write: true, buckets: shipToBuckets });
    if (!claims) return undefined;
    const env = envOf();
    const purchaseId = req.params.purchaseId;
    const refuse = (error, reason = error) => {
      logRefusal({ surface, reason });
      return res.status(409).json({ error });
    };
    const unavailable = (code) => {
      log('warn', { surface, outcome: 'unavailable', reason: typeof code === 'string' ? code : 'unknown' });
      res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
    };
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) {
      logRefusal({ surface, reason: parsed.error });
      return res.status(parsed.status).json({ error: parsed.error });
    }
    const fixture = fixturesFor(req, env);
    const reader = fixture ? fixtureReader : backendReader;
    forgetRead(claims, fixture);
    const current = await readOnce(reader, claims, fixture, { wantsAddress: true, fresh: true });
    if (current && current.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    if (!current || current.kind !== 'accepted') return unavailable(current && current.code);
    const projected = projectPurchaseView(current.purchase, viewOptions(env, purchaseId, claims, req));
    const ref = shipToRefOf(current.purchase);
    if (!projected.ship_to_change || !ref) return refuse('ship_to_closed', 'not_offered');
    if (shownAnother(req, projected.ship_to_seal)) return refuse('address_changed');
    const checked = validateAddress(parsed.body, { required: SHIP_TO_CHANGE_REQUIRED, country: projected.ship_to_change.country });
    if (!checked.ok) {
      logRefusal({ surface, reason: 'invalid_address' });
      return res.status(422).json({ error: 'invalid_address', field_errors: checked.field_errors });
    }
    let answer;
    try {
      answer = reader && typeof reader.changeShipTo === 'function'
        ? await reader.changeShipTo(claims, checked.value, ref)
        : { kind: 'unavailable', code: 'no_writer' };
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    // Whatever happened, the next poll reads afresh.
    forgetRead(claims, fixture);
    switch (answer && answer.kind) {
      case 'accepted': {
        const view = forBrowser(projectPurchaseView(answer.purchase, viewOptions(env, purchaseId, claims, req)), answer.purchase, env, claims, req);
        log('info', { surface, outcome: 'accepted', state: view.state, screen: view.screen });
        return res.status(200).json(view);
      }
      case 'invalid':
        logRefusal({ surface, reason: 'backend_invalid' });
        return res.status(422).json({ error: 'invalid_address', field_errors: sanitizeFieldErrors(answer.field_errors) });
      case 'ship_to_changed': return refuse('address_changed', 'backend_ship_to_changed');
      case 'busy': return refuse('purchase_busy');
      case 'closed': return refuse('ship_to_closed');
      case 'not_found': return res.status(404).json({ error: 'not_found' });
      default: return unavailable(answer && answer.code);
    }
  });

  /*
   * ANOTHER CARD PAGE (docs/agenpas.md, "Add card again"). The provider's page may tell the buyer that their card was not added
   * while the purchase goes on hearing "not yet". The buyer says so here. It goes on ONLY when our own fresh read offers it for
   * the page this one shows; for a page that has a later one already, the answer is what is there now.
   */
  router.post('/agenpas/api/p/:purchaseId/card-page', async (req, res) => {
    const surface = 'card_page';
    const claims = linkGate(req, res, surface, { write: true, buckets: cardPageBuckets });
    if (!claims) return undefined;
    const env = envOf();
    const purchaseId = req.params.purchaseId;
    const refuse = (error, reason = error) => {
      logRefusal({ surface, reason });
      return res.status(409).json({ error });
    };
    const unavailable = (code) => {
      log('warn', { surface, outcome: 'unavailable', reason: typeof code === 'string' ? code : 'unknown' });
      res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
    };
    const viewOf = (purchase) => forBrowser(projectPurchaseView(purchase, viewOptions(env, purchaseId, claims, req)), purchase, env, claims, req);
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) {
      logRefusal({ surface, reason: parsed.error });
      return res.status(parsed.status).json({ error: parsed.error });
    }
    const sent = parsed.body;
    const number = sent && typeof sent === 'object' && !Array.isArray(sent) && Object.keys(sent).length === 1 ? sent.number : null;
    if (!Number.isInteger(number) || number < 0 || number > CARD_PAGES_AGAIN_MAX) {
      logRefusal({ surface, reason: 'invalid_card_page' });
      return res.status(400).json({ error: 'invalid_card_page' });
    }
    const fixture = fixturesFor(req, env);
    const reader = fixture ? fixtureReader : backendReader;
    forgetRead(claims, fixture);
    const current = await readOnce(reader, claims, fixture, { wantsAddress: config.shipTo(env), fresh: config.shipTo(env) });
    if (current && current.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    if (!current || current.kind !== 'accepted') return unavailable(current && current.code);
    const shown = viewOf(current.purchase);
    const offer = shown.card_page_again;
    if (!offer || number > offer.number || (number === offer.number && offer.again === 'no')) return refuse('card_page_closed', 'not_offered');
    if (number < offer.number || offer.again === 'asked') return res.status(200).json(shown);
    let answer;
    try {
      answer = reader && typeof reader.askCardPage === 'function'
        ? await reader.askCardPage(claims, number)
        : { kind: 'unavailable', code: 'no_writer' };
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    // Whatever happened, the next poll reads afresh.
    forgetRead(claims, fixture);
    switch (answer && answer.kind) {
      case 'accepted': {
        const view = viewOf(answer.purchase);
        log('info', { surface, outcome: 'accepted', state: view.state, screen: view.screen });
        return res.status(200).json(view);
      }
      case 'busy': return refuse('purchase_busy');
      case 'closed': return refuse('card_page_closed');
      case 'not_found': return res.status(404).json({ error: 'not_found' });
      default: return unavailable(answer && answer.code);
    }
  });

  // ---- THE SHOP PAY RAIL'S PAGE STEPS (pivota-backend ADR-036, S1 PR 5; only while AGENPAS_SHOP_PAY_ENABLED is on) ----
  //
  // THE BUYER'S CONSENT TO PAY RESTS HERE. The backend's review and Pay routes are scoped by the agent id only (they
  // ignore the user ref), so the buyer binding is the link: every one of these calls the backend ONLY for a request
  // carrying a valid, unexpired link signed for THIS purchase, and the sign-in start and the Pay tap only while the
  // page's own FRESH read offers that very step. The callback is the one route without a link (Shop's redirect lands in
  // a popup): the backend's signed state names the purchase, and the `__Host-` cookie set with the start binds it to the
  // browser that started it.

  /** The common gate of a link-bearing route (Shop Pay's, and the change of the address). Answers and returns null, or returns
   * the verified claims. */
  function linkGate(req, res, surface, { write, buckets = shopPayBuckets }) {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    if (!(write ? ipPressBuckets : ipBuckets).allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) {
      tooMany(res, surface, 'rate_limited_ip');
      return null;
    }
    if (!PURCHASE_ID_RE.test(purchaseId)) {
      res.status(404).json({ error: 'link_invalid' });
      return null;
    }
    if (write) {
      // The card choice's cross-site defence: the exact public Origin, Sec-Fetch-Site same-origin when sent, JSON.
      if (firstString(req.headers.origin) !== config.publicBaseUrl(env)) {
        logRefusal({ surface, reason: 'origin' });
        res.status(403).json({ error: 'forbidden' });
        return null;
      }
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite !== undefined && firstString(fetchSite) !== 'same-origin') {
        logRefusal({ surface, reason: 'sec_fetch_site' });
        res.status(403).json({ error: 'forbidden' });
        return null;
      }
      if (!req._body && !isJsonContentType(req)) {
        logRefusal({ surface, reason: 'unsupported_media_type' });
        res.status(415).json({ error: 'unsupported_media_type' });
        return null;
      }
    }
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface, reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) res.status(503).json({ error: 'unavailable' });
      else if (verdict.reason === REASON.expired) res.status(410).json({ error: 'link_expired', link_ttl_minutes: config.linkTtlMinutes(env) });
      else res.status(404).json({ error: 'link_invalid' });
      return null;
    }
    if (!buckets.allow(`s:${digest(token)}`)) {
      tooMany(res, surface, 'rate_limited_token');
      return null;
    }
    return verdict.claims;
  }

  /** The review and the Pay tap: the buyer's session for this purchase (set by Shop's sign-in in this browser), or
   * refused. The link alone is not enough: the agent holds it too (B1). */
  function shopSessionGate(req, res, surface) {
    if (shopSessionOk(req, config.linkSecret(envOf()), req.params.purchaseId, now())) return true;
    logRefusal({ surface, reason: 'no_buyer_session' });
    res.status(403).json({ error: 'buyer_session_required' });
    return false;
  }

  function shopUnavailable(res, surface, code) {
    log('warn', { surface, outcome: 'unavailable', reason: code || 'unknown' });
    res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
  }

  /** The Shop Pay client for this request: the dev fixtures' only on a dev machine and a loopback Host. */
  function shopClientFor(req) {
    return fixturesFor(req, envOf()) ? fixtureShopPay : shopPayClient;
  }

  /** The page's own fresh read, projected: the view, or null when it answered (404 / 503). Never the read cache. */
  async function shopFreshView(req, res, claims, surface) {
    const env = envOf();
    const fixture = fixturesFor(req, env);
    forgetRead(claims, fixture);
    const current = await readOnce(fixture ? fixtureReader : backendReader, claims, fixture, { wantsAddress: false, fresh: true });
    if (current && current.kind === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return null;
    }
    if (!current || current.kind !== 'accepted') {
      shopUnavailable(res, surface, current && current.code);
      return null;
    }
    return projectPurchaseView(current.purchase, viewOptions(env, req.params.purchaseId, claims, req));
  }

  /** The step the fresh read offers, of that kind, or null. */
  function offeredShopStep(view, kind) {
    const screen = kind === 'wallet_sign_in' ? 'shop_sign_in' : 'shop_pay_review';
    return view && view.screen === screen && view.shop_step && view.shop_step.kind === kind ? view.shop_step : null;
  }

  // THE SIGN-IN START: the body is exactly {}. The rail's terms must be on record (the page offers them with this step).
  router.post('/agenpas/api/p/:purchaseId/shop-login', async (req, res, next) => {
    // Off: not this route at all (the gate above already passes no such POST; this holds for every verb).
    if (!config.shopPay(envOf())) return next('router');
    const surface = 'shop_login';
    const claims = linkGate(req, res, surface, { write: true });
    if (!claims) return undefined;
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
    const sent = parsed.body;
    if (!sent || typeof sent !== 'object' || Array.isArray(sent) || Object.keys(sent).length !== 0) {
      logRefusal({ surface, reason: 'invalid_body' });
      return res.status(400).json({ error: 'invalid_request' });
    }
    const shopPay = shopClientFor(req);
    if (!shopPay) return shopUnavailable(res, surface, 'no_client');
    const view = await shopFreshView(req, res, claims, surface);
    if (!view) return undefined;
    const step = offeredShopStep(view, 'wallet_sign_in');
    if (!step) {
      logRefusal({ surface, reason: 'not_offered' });
      return res.status(409).json({ error: 'sign_in_not_offered' });
    }
    if (step.consent_pending) {
      logRefusal({ surface, reason: 'consent_required' });
      return res.status(409).json({ error: 'consent_required' });
    }
    let answer;
    try {
      answer = await shopPay.startLogin(claims);
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    forgetRead(claims, fixturesFor(req, envOf()));
    if (answer && answer.kind === 'ok') {
      const { authorize_url: url, binding, expires_at: expiresAt } = answer.body;
      // Never a URL of another host, never a binding of another shape: the page would open it, the cookie would carry it.
      if (!shopAuthorizeUrlAllowed(url) || !SHOP_BINDING_RE.test(binding) || !Number.isFinite(Date.parse(expiresAt))) {
        return shopUnavailable(res, surface, 'start_unusable');
      }
      setShopBindingCookie(res, binding);
      setShopForCookie(res, config.linkSecret(envOf()), req.params.purchaseId, binding);
      log('info', { surface, outcome: 'started' });
      return res.status(200).json({ authorize_url: new URL(url).href, expires_at: new Date(Date.parse(expiresAt)).toISOString() });
    }
    if (answer && answer.kind === 'refused' && (answer.code === 'login_closed' || answer.code === 'consent_required')) {
      logRefusal({ surface, reason: answer.code });
      return res.status(409).json({ error: answer.code === 'login_closed' ? 'sign_in_not_offered' : 'consent_required' });
    }
    if (answer && answer.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    return shopUnavailable(res, surface, answer && answer.code);
  });

  // THE CALLBACK PAGE: Shop's redirect lands here (in the popup). Static HTML; its script posts what Shop sent to the
  // route below and says what happened. The query (Shop's code) is never logged, and the page drops it from history.
  router.get(SHOP_CALLBACK_PAGE_PATH, (req, res, next) => {
    const env = envOf();
    if (!config.shopPay(env)) return next('router');
    setPageHeaders(res, env);
    // This page opens nothing: no popup handle is kept on it, whatever opened it.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.type('html');
    return res.status(200).send(SHOP_CALLBACK_HTML);
  });

  // THE CALLBACK: exactly {state, code} or {state, error}, with this browser's binding cookie. One answer, then the
  // cookie goes (a code is used once), unless the backend could not be reached (the page may try again).
  router.post(SHOP_CALLBACK_API_PATH, async (req, res, next) => {
    const env = envOf();
    if (!config.shopPay(env)) return next('router');
    const surface = 'shop_callback';
    setCommonHeaders(res);
    if (!ipPressBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, surface, 'rate_limited_ip');
    if (firstString(req.headers.origin) !== config.publicBaseUrl(env)) {
      logRefusal({ surface, reason: 'origin' });
      return res.status(403).json({ error: 'forbidden' });
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && firstString(fetchSite) !== 'same-origin') {
      logRefusal({ surface, reason: 'sec_fetch_site' });
      return res.status(403).json({ error: 'forbidden' });
    }
    if (!req._body && !isJsonContentType(req)) return res.status(415).json({ error: 'unsupported_media_type' });
    const binding = shopBindingOf(req);
    if (!binding) {
      // Another browser, or a sign-in started more than 10 minutes ago: start it again from the page.
      logRefusal({ surface, reason: 'no_binding' });
      return res.status(409).json({ error: 'login_invalid' });
    }
    // The purchase this sign-in was started for in THIS browser (its MAC ties it to the binding): the buyer's session
    // below is for that purchase only.
    const forPurchase = shopForOf(req, config.linkSecret(env), binding);
    if (!forPurchase) {
      logRefusal({ surface, reason: 'no_for_cookie' });
      return res.status(409).json({ error: 'login_invalid' });
    }
    if (!shopCallbackBuckets.allow(`b:${digest(binding)}`)) return tooMany(res, surface, 'rate_limited_binding');
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
    const sent = parsed.body;
    const keys = sent && typeof sent === 'object' && !Array.isArray(sent) ? Object.keys(sent).sort().join(',') : '';
    const state = sent && typeof sent.state === 'string' && SHOP_STATE_RE.test(sent.state) ? sent.state : null;
    let call = null;
    if (state && keys === 'code,state' && typeof sent.code === 'string' && SHOP_CODE_RE.test(sent.code)) {
      call = { state, binding, code: sent.code };
    } else if (state && keys === 'error,state' && typeof sent.error === 'string' && SHOP_OAUTH_ERROR_RE.test(sent.error)) {
      call = { state, binding, error: sent.error };
    }
    if (!call) {
      logRefusal({ surface, reason: 'invalid_body' });
      return res.status(400).json({ error: 'login_invalid' });
    }
    const shopPay = shopClientFor(req);
    if (!shopPay) return shopUnavailable(res, surface, 'no_client');
    let answer;
    try {
      answer = await shopPay.finishLogin(call);
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    if (answer && answer.kind === 'ok') {
      clearShopBindingCookie(res);
      clearShopForCookie(res);
      // Shop's sign-in finished in THIS browser: it alone may now read the review and press Pay (B1).
      setShopSessionCookie(res, config.linkSecret(env), forPurchase, now());
      log('info', { surface, outcome: 'signed_in' });
      return res.status(200).json({ signed_in: true });
    }
    if (answer && answer.kind === 'refused') {
      clearShopBindingCookie(res);
      clearShopForCookie(res);
      logRefusal({ surface, reason: answer.code });
      const status = answer.status === 400 || answer.status === 404 || answer.status === 409 ? answer.status : 409;
      return res.status(status).json({ error: answer.code });
    }
    return shopUnavailable(res, surface, answer && answer.code);
  });

  // THE REVIEW: the store's checkout as the buyer will pay it, read live by the backend with the buyer's Shop token.
  router.get('/agenpas/api/p/:purchaseId/shop-review', async (req, res, next) => {
    // Off: not this route at all (the gate above already passes no such POST; this holds for every verb).
    if (!config.shopPay(envOf())) return next('router');
    const surface = 'shop_review';
    const claims = linkGate(req, res, surface, { write: false });
    if (!claims) return undefined;
    if (!shopSessionGate(req, res, surface)) return undefined;
    const shopPay = shopClientFor(req);
    if (!shopPay) return shopUnavailable(res, surface, 'no_client');
    const view = await shopFreshView(req, res, claims, surface);
    if (!view) return undefined;
    if (!offeredShopStep(view, 'pay_confirm')) {
      logRefusal({ surface, reason: 'not_offered' });
      return res.status(409).json({ error: 'review_not_offered' });
    }
    let answer;
    try {
      answer = await shopPay.review(claims);
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    if (answer && answer.kind === 'ok') {
      const review = shopReviewFor(answer.body, now());
      if (!review) return shopUnavailable(res, surface, 'review_unusable');
      log('info', { surface, outcome: 'served' });
      return res.status(200).json(review);
    }
    if (answer && answer.kind === 'refused' && (answer.code === 'review_closed' || answer.code === 'checkout_changed')) {
      logRefusal({ surface, reason: answer.code });
      return res.status(409).json({ error: answer.code });
    }
    if (answer && answer.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    return shopUnavailable(res, surface, answer && answer.code);
  });

  // THE PAY TAP: exactly what the review showed. A valid, unexpired link for THIS purchase (linkGate) and the fresh
  // read offering the review, or nothing is sent. The backend records the tap; its sender re-reads the checkout and
  // completes it only if it still matches this tap exactly.
  router.post('/agenpas/api/p/:purchaseId/shop-pay', async (req, res, next) => {
    // Off: not this route at all (the gate above already passes no such POST; this holds for every verb).
    if (!config.shopPay(envOf())) return next('router');
    const surface = 'shop_pay';
    const claims = linkGate(req, res, surface, { write: true });
    if (!claims) return undefined;
    if (!shopSessionGate(req, res, surface)) return undefined;
    const parsed = await readSmallJsonBody(req);
    if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error });
    const tap = shopTapOf(parsed.body);
    if (!tap) {
      logRefusal({ surface, reason: 'invalid_body' });
      return res.status(400).json({ error: 'pay_invalid' });
    }
    const shopPay = shopClientFor(req);
    if (!shopPay) return shopUnavailable(res, surface, 'no_client');
    const view = await shopFreshView(req, res, claims, surface);
    if (!view) return undefined;
    if (!offeredShopStep(view, 'pay_confirm')) {
      logRefusal({ surface, reason: 'not_offered' });
      return res.status(409).json({ error: 'pay_not_offered' });
    }
    let answer;
    try {
      answer = await shopPay.pay(claims, tap);
    } catch {
      answer = { kind: 'unavailable', code: 'threw' };
    }
    forgetRead(claims, fixturesFor(req, envOf()));
    if (answer && answer.kind === 'ok') {
      log('info', { surface, outcome: 'accepted' });
      return res.status(202).json({ accepted: true });
    }
    if (answer && answer.kind === 'refused' && (answer.code === 'pay_closed' || answer.code === 'pay_invalid')) {
      // pay_invalid at the backend: most often the terms version moved on; the page reads the review again.
      logRefusal({ surface, reason: answer.code });
      return res.status(409).json({ error: answer.code === 'pay_closed' ? 'pay_not_offered' : 'review_changed' });
    }
    if (answer && answer.kind === 'not_found') return res.status(404).json({ error: 'not_found' });
    return shopUnavailable(res, surface, answer && answer.code);
  });

  // THE CONSENT POST (only reached while AGENPAS_CONSENT_ENABLED is on: the gate above). Cross-site defence first, before
  // any token or body work: the exact public Origin, Sec-Fetch-Site same-origin and a JSON content type (a plain HTML
  // form can send none of these, and no CORS preflight is ever answered on this host). Then the link, the buckets,
  // a 1 kB strict JSON body of exactly three members, and the gateway's OWN latest read of the purchase: the step must
  // be the one the page offers now, and the versions recorded are that read's, never the browser's.
  const consentJson = express.json({ limit: CONSENT_BODY_LIMIT_BYTES, strict: true, type: () => true });
  function parseConsentJson(req, res) {
    return new Promise((resolve) => {
      try {
        consentJson(req, res, (err) => resolve(err ? { error: err } : { ok: true }));
      } catch (err) {
        resolve({ error: err });
      }
    });
  }

  router.post('/agenpas/api/p/:purchaseId/consent', async (req, res) => {
    const env = envOf();
    setCommonHeaders(res);
    const purchaseId = req.params.purchaseId;
    const refuse = (status, error, reason) => {
      logRefusal({ surface: 'consent', reason });
      return res.status(status).json({ error });
    };
    if (!ipPressBuckets.allow(`ip:${digest(clientIpFromRequest(req) || 'unknown')}`)) return tooMany(res, 'consent', 'rate_limited_ip');
    if (!PURCHASE_ID_RE.test(purchaseId)) return refuse(404, 'link_invalid', 'bad_purchase_id');
    if (firstString(req.headers.origin) !== config.publicBaseUrl(env)) return refuse(403, 'forbidden', 'origin');
    // Sec-Fetch-Site refuses only when it is SENT and says anything but same-origin: older browsers (Safari before
    // 16.4, iOS 15) send none, and the exact Origin, the JSON content type, the link header and the refused preflight
    // already stop a cross-site request.
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && firstString(fetchSite) !== 'same-origin') return refuse(403, 'forbidden', 'sec_fetch_site');
    if (mediaTypeOf(req) !== 'application/json') return refuse(415, 'unsupported_media_type', 'content_type');
    const token = firstString(req.headers[LINK_HEADER]);
    const verdict = verify(token, purchaseId);
    if (!verdict.ok) {
      logRefusal({ surface: 'consent', reason: verdict.reason });
      if (verdict.reason === REASON.noSecret) return res.status(503).json({ error: 'unavailable' });
      if (verdict.reason === REASON.expired) {
        return res.status(410).json({ error: 'link_expired', link_ttl_minutes: config.linkTtlMinutes(env) });
      }
      return res.status(404).json({ error: 'link_invalid' });
    }
    if (!consentBuckets.allow(`t:${digest(token)}`)) return tooMany(res, 'consent', 'rate_limited_token');
    const parsed = await parseConsentJson(req, res);
    if (parsed.error) {
      const tooLarge = parsed.error && (parsed.error.type === 'entity.too.large' || parsed.error.status === 413);
      return refuse(tooLarge ? 413 : 400, tooLarge ? 'payload_too_large' : 'bad_request', tooLarge ? 'body_too_large' : 'body_unparsable');
    }
    // A body some earlier parser already read is held to the same bound.
    if (JSON.stringify(req.body === undefined ? null : req.body).length > CONSENT_BODY_LIMIT_BYTES) {
      return refuse(413, 'payload_too_large', 'body_too_large');
    }
    const consent = consentBodyOf(req.body);
    if (!consent) return refuse(400, 'bad_request', 'body_shape');

    const fixture = fixturesFor(req, env);
    const answer = await readOnce(fixture ? fixtureReader : backendReader, verdict.claims, fixture, { wantsAddress: config.shipTo(env), fresh: config.shipTo(env) });
    if (!answer || answer.kind !== 'accepted') {
      if (answer && answer.kind === 'not_found') return refuse(404, 'not_found', 'not_found');
      res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
      logRefusal({ surface: 'consent', reason: 'read_unavailable' });
      return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
    }
    const toRecord = consentToRecord(answer.purchase, viewOptions(env, purchaseId, verdict.claims, req));
    if (!toRecord || toRecord.step !== consent.step) return refuse(409, 'consent_stale', 'not_offered');
    if (consent.also && toRecord.also !== consent.also) return refuse(409, 'consent_stale', 'also_not_offered');
    if (consent.card_network && !offersNetwork(projectPurchaseView(answer.purchase, viewOptions(env, purchaseId, verdict.claims, req)), consent.card_network)) {
      return refuse(409, 'consent_stale', 'card_network_not_offered');
    }
    // The approval's terms are accepted beside an address: it must be the one this page had drawn when the buyer pressed.
    if (shownAnother(req, toRecord.ship_to_seal)) return refuse(409, 'address_changed', 'address_changed');

    const writer = fixture ? fixtureConsentWriter : backendConsentWriter;
    const { remember, ...accepted } = consent;
    const terms = { ...accepted, terms_version: toRecord.terms_version, privacy_version: toRecord.privacy_version };
    const record = async (buyer) => {
      try {
        return writer && typeof writer.record === 'function'
          ? await writer.record(verdict.claims, buyer ? { ...terms, browser_buyer: buyer } : terms)
          : { kind: 'unavailable', code: 'no_writer' };
      } catch {
        return { kind: 'unavailable', code: 'threw' };
      }
    };
    // THE REMEMBERED BROWSER: only what the page's notice was shown for and the buyer left on. It never costs them the step:
    // a purchase held for a moment is tried again, and one that cannot be made this browser's is accepted as before.
    const remembering = remember === true && config.browserMemory(env) && answer.purchase.browser_memory === true;
    const cookie = remembering ? cookieOf(req, browserMemory.COOKIE) : null;
    const kept = remembering ? (browserMemory.buyerOf(cookie) ? cookie : browserMemory.mintCookie()) : null;
    let written = null;
    if (kept) {
      const buyer = browserMemory.buyerOf(kept);
      written = await record(buyer);
      for (let tries = 1; written && written.kind === 'browser_busy' && tries < BROWSER_BUSY_TRIES; tries += 1) {
        await busyWait(BROWSER_BUSY_WAIT_MS);
        written = await record(buyer);
      }
    }
    if (!written || written.kind === 'browser_busy' || (kept && written.kind === 'refused')) written = await record(null);
    const kind = written && written.kind;
    // An answer that never came may have been a yes: the page's next try must come with the same cookie.
    if (kept && kind !== 'recorded' && kind !== 'stale' && kind !== 'too_soon' && kind !== 'refused') browserMemory.setCookie(res, kept);
    if (kind === 'recorded') {
      if (written.linked === true && kept) browserMemory.setCookie(res, kept);
      // "Not you?" / "Don't remember": whoever's browser it was, it is forgotten here.
      else if (remember === false && cookieOf(req, browserMemory.COOKIE)) browserMemory.clearCookie(res);
      forgetRead(verdict.claims, fixture);
      log('info', { surface: 'consent', outcome: 'recorded', step: consent.step });
      return res.status(200).json({ recorded: true });
    }
    // The backend's dwell has not passed yet: the page waits and lets the buyer press again (nothing changed).
    if (kind === 'too_soon') return refuse(409, 'consent_too_soon', 'too_soon');
    if (kind === 'stale') return refuse(409, 'consent_stale', 'stale');
    if (kind === 'refused') return refuse(400, 'consent_refused', 'refused');
    log('warn', { surface: 'consent', outcome: 'unavailable', reason: (written && typeof written.code === 'string' && written.code) || 'unknown' });
    res.setHeader('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS));
    return res.status(503).json({ error: 'unavailable', retry_after_seconds: UNAVAILABLE_RETRY_AFTER_SECONDS });
  });

  // LOCAL DEVELOPMENT ONLY: a fresh fixture link. Off a dev machine, with the fixture flag off, or on a Host that is
  // not loopback, this path is not ours, exactly like any other unknown path.
  router.get('/agenpas/dev/start', (req, res, next) => {
    const env = envOf();
    if (!fixturesFor(req, env)) return next('router');
    const secret = config.linkSecret(env);
    const name = firstString(req.query.scenario) || 'happy';
    const scenario = Object.prototype.hasOwnProperty.call(SCENARIOS, name) ? SCENARIOS[name] : null;
    if (!secret || !scenario) return next('router');
    const token = mintLinkToken({
      purchaseId: scenario.id, agentId: 'agent_dev_fixture', userRef: 'usr_dev_fixture', aud: config.publicBaseUrl(env), secret,
      ttlSeconds: config.linkTtlSeconds(env), now: now(),
    });
    setCommonHeaders(res);
    // The fixture never opens Shop, so its review scenario starts with the session a real sign-in would have set.
    if (scenario.id.startsWith('sp_')) setShopSessionCookie(res, secret, scenario.id, now());
    return res.redirect(302, `/agenpaz/p/${scenario.id}#t=${token}`);
  });

  return router;
}

/*
 * THE AGENPAS HOST IS EXCLUSIVE. With AgenPas on and AGENPAS_PUBLIC_BASE_URL set, a request whose Host is that
 * origin's host is AgenPas's or nothing: `front` (mounted FIRST in src/server.js, ahead of CORS, the body parser, the
 * internal UI's static files and every route) answers 404 to anything but GET/HEAD under /agenpas/, and `back`
 * (mounted right after the AgenPas router) answers 404 to an /agenpas/ path the router did not serve. So no other
 * gateway page (the internal UI has no CSP) ever shares the origin where the buyer's link token lives
 * (sessionStorage). Off, or on any other host, both call next() and change nothing.
 */
const HOST_REFUSAL_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** The base URL's host name (lower-case, no trailing dot, no port), or null while AgenPas is off / unconfigured. */
function agenpasHostname(env) {
  if (!config.isEnabled(env)) return null;
  const base = config.publicBaseUrl(env);
  return base ? new URL(base).hostname.toLowerCase().replace(/\.$/, '') : null;
}

/** The request's Host, normalised: lower-case host name without a trailing dot, and its port ('' when none). */
function requestHost(req) {
  const raw = String((req && req.headers && req.headers.host) || '').trim().toLowerCase();
  let name = raw;
  let port = '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    name = raw.slice(0, end + 1);
    port = raw.slice(end + 2);
  } else if (raw.lastIndexOf(':') > 0) {
    name = raw.slice(0, raw.lastIndexOf(':'));
    port = raw.slice(raw.lastIndexOf(':') + 1);
  }
  return { name: name.replace(/\.$/, ''), port };
}

/**
 * True when the request is for the AgenPas public host, by HOST NAME: any port and a trailing dot count, so
 * `agenpas.example:8443` and `agenpas.example.` are the AgenPas host too (and get only what it serves). Only the Host
 * header decides; X-Forwarded-Host is never read.
 */
function isOnAgenpasHost(req, env) {
  const hostname = agenpasHostname(env);
  return Boolean(hostname) && requestHost(req).name === hostname;
}

/** The request is EXACTLY the public origin (scheme-default port spelled or not): the one place routes answer. */
function isAgenpasOrigin(req, env) {
  const base = config.publicBaseUrl(env);
  if (!base || !isOnAgenpasHost(req, env)) return false;
  const u = new URL(base);
  const want = u.port || (u.protocol === 'https:' ? '443' : '80');
  const got = requestHost(req).port || (u.protocol === 'https:' ? '443' : '80');
  return got === want;
}

/** The path as it arrived on the request line, before any decoding: absolute-form stripped, no query. */
function rawPathOf(req) {
  let u = String(req.originalUrl || req.url || '');
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(u);
  if (absolute) u = u.slice(absolute[0].length) || '/';
  const cut = u.search(/[?#]/);
  return cut >= 0 ? u.slice(0, cut) : u;
}

// The ONLY paths the AgenPas host admits. Matched on the raw path: an encoded byte, a dot segment, a backslash or a
// double slash is refused outright, so nothing a later decoder (express.static's `send`) could resolve differently
// ever gets past.
const ADMITTED_PATHS = [
  // Any id of plain characters: a well-formed one is the page, anything else the router's friendly "isn't valid" page.
  /^\/agenpaz\/p\/[A-Za-z0-9_-]{1,64}$/,
  /^\/agenpas\/p\/[A-Za-z0-9_-]{1,64}$/,
  /^\/agenpaz\/opening(?:\/approval)?$/,
  /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}$/,
  /^\/agenpas\/api\/p\/(?:pp|ap|rp|sp)_[0-9a-f]{24}\/image$/,
];
const DEV_PATHS = [/^\/agenpas\/dev\/start$/];
const UNSAFE_PATH_RE = /[%\\]|\.\.|\/\/|\/\.(?:\/|$)/;

// The writes the AgenPas host admits besides the consent POST: the address (only while address collection is on), the
// card choice (only while the card picker is on) and the change of the address (only while its flag is on).

function admitted(req, env) {
  // The non-GET shapes: the consent POST (only while AGENPAS_CONSENT_ENABLED is on), the address POST (only while
  // AGENPAS_COLLECT_SHIPPING is on) and the card-choice POST (only while AGENPAS_CARD_PICKER_ENABLED is on). Everything else that is not GET/HEAD (OPTIONS included: no preflight is ever
  // answered here) is refused.
  if (isConsentPost(req, env)) return true;
  const raw = rawPathOf(req);
  if (UNSAFE_PATH_RE.test(raw)) return false;
  if (req.method === 'POST') {
    return (config.collectShipping(env) && SHIPPING_PATH_RE.test(raw)) || (config.cardPicker(env) && CARD_CHOICE_PATH_RE.test(raw))
      || (config.deliveryChange(env) && SHIP_TO_PATH_RE.test(raw))
      || CARD_PAGE_PATH_RE.test(raw)
      || isShopPayPost(req, raw, env)
      // The product picker's API (src/selection/router.js), only while the picker is configured.
      || (selectionConfig.available(env) && SELECTION_API_PATH_RE.test(raw))
      // The basket page's API (src/basket/router.js), only while the basket is configured.
      || (basketConfig.available(env) && BASKET_API_PATH_RE.test(raw));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (ASSET_PATHS.has(raw) || ADMITTED_PATHS.some((re) => re.test(raw))) return true;
  if (isShopPayGet(raw, env)) return true;
  // The product picker's page and its two assets (src/selection/router.js), only while the picker is configured.
  if (selectionConfig.available(env) && (SELECTION_PAGE_PATH_RE.test(raw) || SELECTION_ASSET_PATHS.has(raw))) return true;
  // The basket page and its two assets (src/basket/router.js), only while the basket is configured.
  if (basketConfig.available(env) && (BASKET_PAGE_PATH_RE.test(raw) || BASKET_ASSET_PATHS.has(raw))) return true;
  return config.devFixturesEnabled(env) && isLoopbackHost(req) && DEV_PATHS.some((re) => re.test(raw));
}

/*
 * THE AGENPAS HOST IS EXCLUSIVE. With AgenPas on and AGENPAS_PUBLIC_BASE_URL set, a request whose Host is that
 * origin's host name (any port, trailing dot or case) is AgenPas's or nothing:
 *   front  mounted FIRST in src/server.js (ahead of CORS, the body parser, the internal UI's static files and every
 *          route): 404 unless the request is a GET/HEAD of exactly one of the AgenPas route shapes (ADMITTED_PATHS,
 *          judged on the raw path; /agenpas/dev/start only with the fixtures armed on a loopback Host).
 *   back   mounted right after the AgenPas router: 404 for an admitted path the router did not serve.
 * Each refusal names its guard (`X-Agenpas-Guard: front|back`). The internal UI's static handler also skips this
 * host (onHost). Off, or on any other host, both call next() and change nothing.
 */
function createAgenpasHostGuard(deps = {}) {
  const envOf = () => deps.env || process.env;
  const refuse = (res, which) => {
    setCommonHeaders(res);
    res.setHeader('Content-Security-Policy', HOST_REFUSAL_CSP);
    res.setHeader('X-Agenpas-Guard', which);
    return res.status(404).type('text/plain').send('Not found');
  };
  return Object.freeze({
    onHost: (req) => isOnAgenpasHost(req, envOf()),
    async front(req, res, next) {
      const env = envOf();
      if (!isOnAgenpasHost(req, env)) return next();
      if (!admitted(req, env)) return refuse(res, 'front');
      // The consent POST's body is parsed by its own route (strict, at most 1 kB).
      if (req.method !== 'POST' || isConsentPost(req, env)) return next();
      // The admitted write's body is read HERE, capped, before the app's own 10 MB JSON parser can (it skips a body
      // already read). JSON only.
      if (!isJsonContentType(req)) {
        setCommonHeaders(res);
        return res.status(415).json({ error: 'unsupported_media_type' });
      }
      const parsed = await readSmallJsonBody(req);
      if (!parsed.ok) {
        setCommonHeaders(res);
        return res.status(parsed.status).json({ error: parsed.error });
      }
      return next();
    },
    // The app's global JSON parser skips this host: the bodies it admits are parsed here (the consent POST by its own
    // route, strictly and at most 1 kB; the address POST by front() above, at most 4 KB). False while AgenPas is off,
    // so the parser is then exactly as before.
    skipsGlobalBodyParser: (req) => isOnAgenpasHost(req, envOf()),
    back(req, res, next) {
      return isOnAgenpasHost(req, envOf()) ? refuse(res, 'back') : next();
    },
  });
}

module.exports = {
  CONSENT_BODY_LIMIT_BYTES,
  LINK_HEADER,
  contentSecurityPolicy,
  createAgenpasHostGuard,
  createAgenpasRouter,
};
