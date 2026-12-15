'use strict';

/*
 * Basket link tokens (ADR-035 D7): a signed, expiring grant to ONE basket, in the picker token's format
 * (src/selection/token.js) with its own signing prefix and id rule, so a selection token never verifies as a basket
 * token and the reverse. The agent and buyer-ref rules are the selection token's own (one rule with the backend).
 *
 * FORMAT. `v1.<payload>.<signature>`, both base64url without padding.
 *   payload    {v:1, k:"l", aud:<public origin>, b:<basket id>, a:<agent id>, u:<gateway user ref>, iat, exp, n}
 *   signature  HMAC-SHA256(AGENT_SELECTION_LINK_SECRET, "agent-basket:v1." + <payload>)
 *   k "l"  the LAUNCH token, in the buyer_url's fragment (`#b=`): at most 24 h, never past the basket's own expiry;
 *          "Open in your browser" mints a 5-minute one.
 *   k "s"  the SESSION token the page sends in `X-Basket-Session` (no cookie), at most 30 min, renewed on every
 *          answer while the basket lives.
 *
 * VERIFY ORDER. Shape -> signature (constant time, canonical base64url only) -> payload -> version -> kind -> audience
 * -> the basket the route names -> issued-at not in the future (60 s skew) -> lifetime within the cap -> not expired.
 */

const crypto = require('node:crypto');
const selectionToken = require('../selection/token');

const VERSION = 'v1';
const SIGNING_PREFIX = 'agent-basket:v1.';
const KIND = Object.freeze({ launch: 'l', session: 's' });
const MAX_LIFETIME_SECONDS = Object.freeze({ l: 24 * 3600, s: 30 * 60 });
const TRANSFER_SECONDS = 5 * 60;
const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_CHARS = 2048;
const BASKET_ID_RE = /^bsk_[0-9a-f]{24}$/; // the backend ledger's own rule (db/agent_product_baskets.py)
const { AGENT_RE, USER_REF_RE } = selectionToken;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const AUD_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;

const REASON = Object.freeze({
  noSecret: 'no_secret', malformed: 'malformed', badSignature: 'bad_signature', wrongKind: 'wrong_kind',
  wrongAudience: 'wrong_audience', wrongBasket: 'wrong_basket', notYetValid: 'not_yet_valid',
  lifetimeTooLong: 'lifetime_too_long', expired: 'expired',
});

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (secret, part) => crypto.createHmac('sha256', secret).update(SIGNING_PREFIX + part, 'utf8').digest();
const seconds = (now) => Math.floor((typeof now === 'number' ? now : Date.now()) / 1000);

/** Mint a token; `notAfter` (unix seconds) is the basket's expiry. Throws on bad input (callers check first). */
function mintBasketToken({ kind, basketId, agentId, userRef, aud, secret, ttlSeconds, notAfter, now } = {}) {
  if (typeof secret !== 'string' || !secret) throw new Error('basket token: no secret');
  if (!Object.values(KIND).includes(kind)) throw new Error('basket token: bad kind');
  if (typeof aud !== 'string' || !AUD_RE.test(aud)) throw new Error('basket token: bad audience');
  if (typeof basketId !== 'string' || !BASKET_ID_RE.test(basketId)) throw new Error('basket token: bad id');
  if (typeof agentId !== 'string' || !AGENT_RE.test(agentId)) throw new Error('basket token: bad agent');
  if (typeof userRef !== 'string' || !USER_REF_RE.test(userRef)) throw new Error('basket token: bad user ref');
  const iat = seconds(now);
  const cap = MAX_LIFETIME_SECONDS[kind];
  let exp = iat + Math.min(cap, Math.max(1, Math.floor(Number(ttlSeconds) || cap)));
  if (Number.isSafeInteger(notAfter)) exp = Math.min(exp, notAfter);
  if (exp <= iat) throw new Error('basket token: already expired');
  const payload = { v: 1, k: kind, aud, b: basketId, a: agentId, u: userRef, iat, exp, n: b64url(crypto.randomBytes(9)) };
  const part = b64url(JSON.stringify(payload));
  return `${VERSION}.${part}.${b64url(sign(secret, part))}`;
}

/** @returns {{ok: true, claims: {basketId, agentId, userRef, iat, exp}} | {ok: false, reason}} */
function verifyBasketToken(token, { kind, basketId, aud, secret, now } = {}) {
  if (typeof secret !== 'string' || !secret) return { ok: false, reason: REASON.noSecret };
  if (typeof aud !== 'string' || !AUD_RE.test(aud)) return { ok: false, reason: REASON.wrongAudience };
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_CHARS) return { ok: false, reason: REASON.malformed };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION || !B64URL_RE.test(parts[1]) || !B64URL_RE.test(parts[2])) {
    return { ok: false, reason: REASON.malformed };
  }
  const expected = sign(secret, parts[1]);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: REASON.badSignature };
  if (given.toString('base64url') !== parts[2]) return { ok: false, reason: REASON.badSignature };
  let p;
  try {
    p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: REASON.malformed };
  }
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.v !== 1 || typeof p.b !== 'string' || !BASKET_ID_RE.test(p.b)
    || typeof p.a !== 'string' || !AGENT_RE.test(p.a) || typeof p.u !== 'string' || !USER_REF_RE.test(p.u)
    || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) || !Object.values(KIND).includes(p.k)) {
    return { ok: false, reason: REASON.malformed };
  }
  if (p.k !== kind) return { ok: false, reason: REASON.wrongKind };
  if (p.aud !== aud) return { ok: false, reason: REASON.wrongAudience };
  if (p.b !== basketId) return { ok: false, reason: REASON.wrongBasket };
  const t = seconds(now);
  if (p.iat > t + CLOCK_SKEW_SECONDS) return { ok: false, reason: REASON.notYetValid };
  if (p.exp <= p.iat || p.exp - p.iat > MAX_LIFETIME_SECONDS[p.k]) return { ok: false, reason: REASON.lifetimeTooLong };
  if (t >= p.exp) return { ok: false, reason: REASON.expired };
  return { ok: true, claims: { basketId: p.b, agentId: p.a, userRef: p.u, iat: p.iat, exp: p.exp } };
}

module.exports = { BASKET_ID_RE, KIND, MAX_LIFETIME_SECONDS, REASON, TRANSFER_SECONDS, mintBasketToken, verifyBasketToken };
