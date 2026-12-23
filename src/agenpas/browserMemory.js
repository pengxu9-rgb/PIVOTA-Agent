'use strict';

/*
 * THE REMEMBERED BROWSER (docs/agenpas.md; AGENPAS_BROWSER_MEMORY_ENABLED, default off).
 *
 * A person who buys through two assistants is two buyers to the payment partner, and a card added through one cannot be added
 * through the other in the same browser. So the page keeps a random cookie, set when the buyer accepts the card step's terms
 * beside the notice that says so, and the backend makes that purchase for THIS BROWSER: the next assistant's purchase finds
 * the card. The backend only ever gets the cookie's SHA-256. No account, and nothing about the person is in it.
 *
 * WHO SEES THE CARDS. The assistant holds the page's link too, so the link is no proof. A purchase made for a browser
 * (`browser_buyer` on the backend's body) shows its saved cards only to a request with that browser's cookie, or with the
 * hand-over that browser gave the buyer to finish in another one (`handover`: this purchase, this link, that browser).
 * Anyone else can only add a card. This holds with the flag off too. Paying always needs the card's own passkey.
 */

const crypto = require('crypto');

const COOKIE = '__Host-agenpaz_browser';
const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/;
const COOKIE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;
const BUYER_RE = /^[0-9a-f]{64}$/;
const HANDOVER_HEADER = 'x-agenpas-browser';
const HANDOVER_TAG = 'agenpas-browser-handover/v1';

const mintCookie = () => crypto.randomBytes(32).toString('base64url');

/** What the backend knows this browser by, or null when the value is no cookie of ours. */
function buyerOf(cookie) {
  return typeof cookie === 'string' && COOKIE_RE.test(cookie)
    ? crypto.createHash('sha256').update(`agenpaz-browser/v1:${cookie}`).digest('hex') : null;
}

function setCookie(res, value) {
  res.append('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Strict`);
}

function clearCookie(res) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`);
}

function handover(mac, secret, claims, buyer) {
  return secret && buyer ? mac(secret, HANDOVER_TAG, [claims.purchaseId, claims.exp, buyer]) : null;
}

/** Whether this request may see the cards of a body the backend named a browser on (an unreadable name: nobody). */
function holds({ purchase, buyer, handed, mac, macEqual, secret, claims }) {
  const owner = purchase.browser_buyer;
  if (typeof owner !== 'string' || !BUYER_RE.test(owner)) return false;
  if (buyer && macEqual(buyer, owner)) return true;
  const expected = handover(mac, secret, claims, owner);
  return Boolean(expected && typeof handed === 'string' && COOKIE_RE.test(handed) && macEqual(handed, expected));
}

/** The view for anyone else: no saved card on it at all; a new card can still be added. */
function withoutCards(view) {
  const out = { ...view };
  delete out.payment_card;
  delete out.can_use_saved_card;
  if (out.card_choice) out.card_choice = { ...out.card_choice, withheld: true, cards: [] };
  return out;
}

module.exports = { COOKIE, HANDOVER_HEADER, buyerOf, clearCookie, handover, holds, mintCookie, setCookie, withoutCards };
