'use strict';

const crypto = require('node:crypto');

// Which currency the storefront's `.js` prices are in, for DISPLAY only (the backend quote decides what is charged).
//
// `/products/<handle>.js` never names its currency, and a store with several markets answers in the currency of the
// place that asks. So the price is shown only when the store itself says it is in US dollars, by the same two proofs
// the backend uses (pivota-backend services/shopify_presentment.py, scripts/backfill_shopify_variant_ids.py):
//   1. the `cart_currency` cookie set by the SAME answer that carried the price (read here, never sent back);
//   2. a store that sets no such cookie: its classic product JSON (`/products/<handle>.json`), whose variants name
//      their own `price_currency`. It must be the same product, in USD, with every price equal to the `.js` one.
// Anything else (another currency, two values, no answer, a price that differs) is "not known": the page shows no price
// until the backend has quoted one, as before. Never a default, never a conversion.

const JSON_TIMEOUT_MS = 4000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MEMO_MS = 5 * 60 * 1000;
const MEMO_MAX = 5000;

/** Every Set-Cookie of one answer. Our store transports may join them with commas; a date's own comma is kept. */
function setCookies(headers) {
  const lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie')];
  return lines.filter((l) => typeof l === 'string').flatMap((l) => l.split(/,\s*(?=[!#$%&'*+.^_`|~0-9A-Za-z-]+=)/));
}

/** `{ currency }` from the answer's own `cart_currency` cookie; `{ absent: true }` without one; `{}` when unclear. */
function cookieCurrency(headers) {
  const values = new Set();
  for (const line of setCookies(headers)) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === 'cart_currency') values.add(pair.slice(eq + 1).trim());
  }
  if (!values.size) return { absent: true };
  const [value] = values;
  return values.size === 1 && /^[A-Z]{3}$/.test(value) ? { currency: value } : {};
}

/** A major-unit USD string ("16.00", "16") in cents, or null. Never rounded. */
function cents(price) {
  const m = typeof price === 'string' && /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(price.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : null;
}

/** 'USD' when the classic product JSON names this same product's prices in USD, each equal to the `.js` price. */
function jsonCurrency(body, { product, choices }) {
  const other = body && typeof body === 'object' ? body.product : null;
  if (!other || typeof other !== 'object' || other.id !== product.id || other.handle !== product.handle
      || !Array.isArray(other.variants)) return null;
  const byId = new Map(other.variants.filter((v) => v && typeof v === 'object').map((v) => [String(v.id), v]));
  const priced = choices.filter((c) => c.amount !== null);
  const same = (c) => {
    const v = byId.get(c.id);
    return Boolean(v) && v.price_currency === 'USD' && cents(v.price) === c.amount;
  };
  return priced.length && byId.size === other.variants.length && priced.every(same) ? 'USD' : null;
}

/** The exact prices an answer names, variant by variant. */
const pricesKey = (choices) => crypto.createHash('sha256').update(JSON.stringify(choices.map((c) => [c.id, c.amount]))).digest('hex');

/**
 * What product pages were found to be priced in, so a store without the cookie is asked once, not on every view. An
 * entry speaks only for the exact prices it was found with: a store that answers with other numbers (another market's,
 * or a changed price) is asked again.
 */
function createCurrencyMemo({ now = Date.now } = {}) {
  const seen = new Map(); // product url -> {at, prices, currency}
  return {
    get(url, prices, { anyAge = false } = {}) {
      const hit = seen.get(url);
      return hit && hit.prices === prices && (anyAge || now() - hit.at < MEMO_MS) ? hit : null;
    },
    set(url, prices, currency) {
      seen.delete(url);
      seen.set(url, { at: now(), prices, currency });
      if (seen.size > MEMO_MAX) seen.delete(seen.keys().next().value);
    },
  };
}

/**
 * The currency of one `.js` answer's prices: 'USD' or null (not known, or another currency). Never throws.
 * @param {{ res: Response, url: string, product: object, choices: object[], memo?: object, read?: Function }} input
 *   read(url, timeoutMs): one more admitted read of the same store, or null when the host's own limit says no. Left out
 *   where the buyer waits for the check or the approval: then only the cookie and what is remembered speak, and an
 *   older entry still counts while the prices are the same (the price on the page does not vanish at the check).
 */
async function shownCurrency({ res, url, product, choices, memo, read }) {
  try {
    const cookie = cookieCurrency(res.headers);
    if (!cookie.absent) return cookie.currency === 'USD' ? 'USD' : null;
    if (!memo) return null;
    const prices = pricesKey(choices);
    const known = memo.get(url, prices, { anyAge: !read });
    if (known) return known.currency;
    if (!read) return null;
    let currency = null;
    try {
      const answer = await read(`${url}.json`, JSON_TIMEOUT_MS);
      if (answer && !answer.redirected && answer.status === 200) {
        const raw = await answer.text();
        if (Buffer.byteLength(raw) <= MAX_BODY_BYTES) currency = jsonCurrency(JSON.parse(raw), { product, choices });
      }
    } finally {
      memo.set(url, prices, currency);
    }
    return currency;
  } catch {
    return null;
  }
}

module.exports = { cookieCurrency, createCurrencyMemo, jsonCurrency, shownCurrency, MEMO_MS };
