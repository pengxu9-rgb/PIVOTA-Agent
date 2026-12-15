'use strict';

const crypto = require('node:crypto');
const { MAX_LIFETIME_SECONDS } = require('./linkToken');
const { formatPurchaseMoney } = require('./assets/money');
const { DEFAULT_STEP, isCardStep } = require('./cards');

const VERSION = 'p2.';
const KEY_LABEL = 'agenpas:public-link-preview:v2';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_TOKEN_CHARS = 1024;
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

// Only the separately derived key and these public bindings are used to open a preview.
// A preview can be read by any instance, but cannot authorize a purchase read or write.
function previewKey(secret) {
  return crypto.createHmac('sha256', secret).update(KEY_LABEL).digest();
}

function previewContext(aud, purchaseId) {
  return Buffer.from(JSON.stringify([aud, purchaseId]));
}

function formatTotal({ totalMinor, currency }) {
  return CURRENCIES.has(currency) ? formatPurchaseMoney(totalMinor, currency) : null;
}

function merchantSummary(preview) {
  if (!preview || typeof preview.merchant !== 'string') return null;
  const merchant = preview.merchant.trim();
  // Accept public merchant labels (including Unicode, apostrophes and ampersands).
  // Drop control characters, URL/email-shaped inputs and line breaks as a whole.
  if (!merchant || merchant.length > 96 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@/\\]/u.test(merchant)) return null;
  const parts = [merchant];
  if (Number.isSafeInteger(preview.quantity) && preview.quantity > 0 && preview.quantity <= 99) {
    parts.push(preview.quantity === 1 ? '1 item' : `${preview.quantity} items`);
  }
  return parts.join(' · ');
}

function mintPreviewToken({ preview, purchaseId, aud, secret, issuedAt, expiresAt }) {
  // An optional preview that cannot be built must never prevent issuing the buyer's checkout link.
  try {
    const summary = merchantSummary(preview);
    if (!summary) return null;
    // A settled total lasts as long as the link. An open quote can expire sooner.
    const { quoteExpiresAtMs = expiresAt * 1000 } = preview;
    const total = formatTotal(preview);
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', previewKey(secret), iv);
    cipher.setAAD(previewContext(aud, purchaseId));
    // The step the link opens on (cards.js), for the card's picture. Anything else is left out: the general card.
    const step = isCardStep(preview.step) ? preview.step : undefined;
    const payload = JSON.stringify({ summary, total, totalExpiresAtMs: quoteExpiresAtMs, step, issuedAt, expiresAt });
    const encrypted = Buffer.concat([iv, cipher.update(payload, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return VERSION + encrypted.toString('base64url');
  } catch {
    return null;
  }
}

/**
 * The link's preview, or null: `{ summary, step }`. `summary` is "merchant · n items", with " · total" until the
 * quote's deadline; `step` is the card's step. An approval whose quoted total has expired shows the general card:
 * the quote it named is gone.
 */
function readPreviewCard({ token, purchaseId, aud, secret, now = Date.now() } = {}) {
  if (!secret || !aud || !purchaseId || typeof token !== 'string' || token.length > MAX_TOKEN_CHARS
    || !token.startsWith(VERSION)) return null;
  try {
    const encoded = token.slice(VERSION.length);
    const packed = Buffer.from(encoded, 'base64url');
    if (packed.length <= IV_BYTES + TAG_BYTES || packed.toString('base64url') !== encoded) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', previewKey(secret), packed.subarray(0, IV_BYTES));
    decipher.setAAD(previewContext(aud, purchaseId));
    decipher.setAuthTag(packed.subarray(-TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(packed.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
    const { summary, total, totalExpiresAtMs, step, issuedAt, expiresAt } = JSON.parse(plaintext.toString('utf8'));
    const t = Math.floor(now / 1000);
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt
      || expiresAt - issuedAt > MAX_LIFETIME_SECONDS || t < issuedAt - 60 || t >= expiresAt) return null;
    if (typeof summary !== 'string') return null;
    const quoted = typeof total === 'string';
    const live = quoted && Number.isSafeInteger(totalExpiresAtMs) && now < totalExpiresAtMs;
    const known = isCardStep(step) ? step : DEFAULT_STEP;
    return { summary: live ? `${summary} · ${total}` : summary, step: known === 'approve' && quoted && !live ? DEFAULT_STEP : known };
  } catch {
    // Old keys, malformed tokens and missing previews all render the same static branded card.
    return null;
  }
}

/** The card's purchase line alone ("merchant · n items[ · total]"), or null. */
function readPreviewDescription(input) {
  const preview = readPreviewCard(input);
  return preview ? preview.summary : null;
}

module.exports = { mintPreviewToken, readPreviewCard, readPreviewDescription };
