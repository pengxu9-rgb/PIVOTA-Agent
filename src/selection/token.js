'use strict';

/*
 * Picker tokens: a signed, expiring grant to ONE product selection, modelled on src/agenpas/linkToken.js (same format,
 * same verify order, its own secret and signing prefix, so neither page's token verifies on the other).
 *
 * FORMAT. `v1.<payload>.<signature>`, both base64url without padding.
 *   payload    {v:1, k:"l"|"s", aud:<public origin>, s:<selection id>, a:<agent id>, u:<gateway user ref>, iat, exp, n}
 *   signature  HMAC-SHA256(AGENT_SELECTION_LINK_SECRET, "agent-selection:v1." + <payload>)
 *   k "l"  the LAUNCH token, in the buyer_url's fragment (`#s=`): at most 24 h (the picker session, Peng 12-15), never
 *          past the selection's own expiry; "Open in browser" mints a 5-minute one. Reusable within its lifetime, like
 *          the AgenPas link (decided: not single-use).
 *   k "s"  the SESSION token the page sends in `X-Selection-Session` (no cookie: embedded views may drop them), at
 *          most 30 min, renewed on every answer while the selection lives.
 * Signed, not encrypted: it carries only pseudonymous ids (the gateway's `usr_…` ref), never buyer details.
 *
 * VERIFY ORDER. Shape -> signature (constant time, canonical base64url only) -> payload -> version -> kind -> audience
 * -> the selection the route names -> issued-at not in the future (60 s skew) -> lifetime within the kind's cap -> not
 * expired.
 */

const crypto = require('node:crypto');

const VERSION = 'v1';
const SIGNING_PREFIX = 'agent-selection:v1.';
const KIND = Object.freeze({ launch: 'l', session: 's' });
const MAX_LIFETIME_SECONDS = Object.freeze({ l: 24 * 3600, s: 30 * 60 });
const TRANSFER_SECONDS = 5 * 60;
const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_CHARS = 2048;
const SELECTION_ID_RE = /^sel_[0-9a-f]{24}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
// THE backend's one agent-id rule (db/agent_product_selections.py AGENT_ID_RE, which the selection routes use; ids are
// minted `agent_<hex>`): a token for an agent id the backend would refuse would only send the buyer to a 404. Narrower
// than the checkout token's (which allows | and @, up to 200).
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const USER_REF_RE = /^usr_[A-Za-z0-9_-]{8,64}$/; // the backend ledger's own rule (db/agent_product_selections.py)
const AUD_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;

const REASON = Object.freeze({
  noSecret: 'no_secret', malformed: 'malformed', badSignature: 'bad_signature', wrongKind: 'wrong_kind',
  wrongAudience: 'wrong_audience', wrongSelection: 'wrong_selection', notYetValid: 'not_yet_valid',
  lifetimeTooLong: 'lifetime_too_long', expired: 'expired',
});

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (secret, part) => crypto.createHmac('sha256', secret).update(SIGNING_PREFIX + part, 'utf8').digest();
const seconds = (now) => Math.floor((typeof now === 'number' ? now : Date.now()) / 1000);

/**
 * Mint a token. `notAfter` (unix seconds): the selection's own expiry; the token never outlives it. Throws on bad input
 * (a programming error): callers check first.
 */
function mintSelectionToken({ kind, selectionId, agentId, userRef, aud, secret, ttlSeconds, notAfter, now } = {}) {
  if (typeof secret !== 'string' || !secret) throw new Error('selection token: no secret');
  if (!Object.values(KIND).includes(kind)) throw new Error('selection token: bad kind');
  if (typeof aud !== 'string' || !AUD_RE.test(aud)) throw new Error('selection token: bad audience');
  if (typeof selectionId !== 'string' || !SELECTION_ID_RE.test(selectionId)) throw new Error('selection token: bad id');
  if (typeof agentId !== 'string' || !AGENT_RE.test(agentId)) throw new Error('selection token: bad agent');
  if (typeof userRef !== 'string' || !USER_REF_RE.test(userRef)) throw new Error('selection token: bad user ref');
  const iat = seconds(now);
  const cap = MAX_LIFETIME_SECONDS[kind];
  let exp = iat + Math.min(cap, Math.max(1, Math.floor(Number(ttlSeconds) || cap)));
  if (Number.isSafeInteger(notAfter)) exp = Math.min(exp, notAfter);
  if (exp <= iat) throw new Error('selection token: already expired');
  const payload = { v: 1, k: kind, aud, s: selectionId, a: agentId, u: userRef, iat, exp, n: b64url(crypto.randomBytes(9)) };
  const part = b64url(JSON.stringify(payload));
  return `${VERSION}.${part}.${b64url(sign(secret, part))}`;
}

/** @returns {{ok: true, claims: {selectionId, agentId, userRef, iat, exp}} | {ok: false, reason}} */
function verifySelectionToken(token, { kind, selectionId, aud, secret, now } = {}) {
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
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.v !== 1 || typeof p.s !== 'string' || !SELECTION_ID_RE.test(p.s)
    || typeof p.a !== 'string' || !AGENT_RE.test(p.a) || typeof p.u !== 'string' || !USER_REF_RE.test(p.u)
    || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) || !Object.values(KIND).includes(p.k)) {
    return { ok: false, reason: REASON.malformed };
  }
  if (p.k !== kind) return { ok: false, reason: REASON.wrongKind };
  if (p.aud !== aud) return { ok: false, reason: REASON.wrongAudience };
  if (p.s !== selectionId) return { ok: false, reason: REASON.wrongSelection };
  const t = seconds(now);
  if (p.iat > t + CLOCK_SKEW_SECONDS) return { ok: false, reason: REASON.notYetValid };
  if (p.exp <= p.iat || p.exp - p.iat > MAX_LIFETIME_SECONDS[p.k]) return { ok: false, reason: REASON.lifetimeTooLong };
  if (t >= p.exp) return { ok: false, reason: REASON.expired };
  return { ok: true, claims: { selectionId: p.s, agentId: p.a, userRef: p.u, iat: p.iat, exp: p.exp } };
}

module.exports = {
  AGENT_RE, KIND, MAX_LIFETIME_SECONDS, REASON, SELECTION_ID_RE, TRANSFER_SECONDS, USER_REF_RE,
  mintSelectionToken, verifySelectionToken,
};
