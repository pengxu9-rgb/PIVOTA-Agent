'use strict';

/*
 * AgenPas configuration (docs/agenpas.md). Every value is read from the environment AT CALL TIME, so a flag is live
 * (no restart, and a test can flip it between requests). Nothing here logs or returns a secret's value.
 *
 *   AGENPAS_ENABLED               default OFF. Off: every /agenpas path falls through to the app's normal not-found
 *                                 handling (byte-identical to before AgenPas existed), and start_purchase answers
 *                                 exactly as before (no `agenpas_url`).
 *   AGENPAS_LINK_SECRET           the HMAC-SHA256 key for link tokens. Missing or shorter than 32 characters: the
 *                                 feature refuses (no link is minted, every link is refused).
 *   AGENPAS_LINK_TTL_SECONDS      link lifetime; default and maximum 1800 (30 min), minimum 60.
 *   AGENPAS_PUBLIC_BASE_URL       the https origin minted links point at (e.g. https://agenpas-host.example), and
 *                                 the ONLY host the routes answer on. No value: no link is minted and no route is
 *                                 served. A dedicated origin is recommended (docs/agenpas.md). http://localhost is
 *                                 accepted only while the dev fixtures are actually enabled.
 *   AGENPAS_INTERNAL_READ_KEY     the dedicated key the gateway presents (X-Internal-Key) on the backend's internal
 *                                 buyer read. No value: every read is `unavailable`.
 *   AGENPAS_HOSTED_HOSTS          comma-separated exact host names the payment partner serves its hosted pages from.
 *                                 Default empty = every hosted page URL is refused (the page shows no button).
 *   AGENPAS_EMBED_HOSTED_PAGES    default OFF: hosted pages open in a popup / new tab (they cannot be framed today).
 *                                 On: the page frames them instead (CSP frame-src widened to the allowlisted hosts).
 *   AGENPAS_COLLECT_SHIPPING      default OFF (inside AGENPAS_ENABLED). On: when the purchase lacks a shipping address
 *                                 or email, the page asks for it and submits it (POST /agenpas/api/p/:id/shipping-
 *                                 address). Off: the page says "Go back to the chat to add your address".
 *   AGENPAS_CARD_PICKER_ENABLED   default OFF (inside AGENPAS_ENABLED). On: while the backend says an A2A purchase waits
 *                                 for the buyer's card (its `card_choice`, behind the backend's flag of the same name),
 *                                 the page shows the card it will pay with, lets the buyer pick another saved card and
 *                                 confirms it on Approve (POST /agenpas/api/p/:id/card-choice). Counts only while
 *                                 AGENPAS_CONSENT_ENABLED is on too (the approval terms come first). Off: that route does
 *                                 not exist and the page is as before.
 *   AGENPAS_BROWSER_MEMORY_ENABLED  default OFF (needs the card choice above). On: while the backend offers it (its flag of
 *                                 the same name), the card step says this browser will remember the buyer's card, and
 *                                 accepting its terms sets the cookie (browserMemory.js). Turn the backend's on first.
 *   AGENPAS_SHIP_TO_ENABLED       default OFF (inside AGENPAS_ENABLED). On: an A2A purchase's name and shipping address
 *                                 (the backend's `ship_to`, behind its flag of the same name) are shown wherever the
 *                                 buyer accepts the approval's terms or approves, and WITHOUT them that step offers
 *                                 nothing: no terms, no button. Turn the backend's flag on first, this one off first.
 *   AGENPAS_DELIVERY_CHANGE_ENABLED  default OFF (needs the address above and the card choice). On: the buyer's email is shown
 *                                 with the address, and while the backend says they may be corrected (its `can_change_ship_to`,
 *                                 behind its flag of the same name) the page has "Change" there (POST /agenpas/api/p/:id/
 *                                 ship-to). Off: that route does not exist and the page is as before.
 *   AGENPAS_CHAT_DELIVERY_ENABLED   default OFF, and only while AGENPAS_DELIVERY_CHANGE_ENABLED is in effect (a chat can hear an
 *                                 address wrong; the buyer sees it and can change it). On, with links minted for the A2A rail:
 *                                 the tool add_delivery_details is listed (mcp-server/src/deliveryDetailsTool.js), and the
 *                                 purchase tools say the buyer may give their email and address in the chat or on the page.
 *   AGENPAS_BUYER_CANCEL_ENABLED  default OFF (inside AGENPAS_ENABLED). On: while the backend says the buyer may still end the
 *                                 purchase (its `can_cancel`, behind its flag of the same name), the page has "Cancel this
 *                                 purchase" (POST /agenpas/api/p/:id/cancel). Off: that route does not exist and the page and
 *                                 the tool descriptions are as before. Turn the backend's flag on first.
 *   AGENPAS_DEV_FIXTURES          local development only: canned purchases instead of the backend. Refused (treated as
 *                                 off) on any managed platform or production environment (src/config/platform.js).
 *
 * CONSENT AND THE REAP RAIL (docs/agenpas.md, "Terms and privacy consent"). Each defaults OFF / to today's behaviour:
 *   AGENPAS_CONSENT_ENABLED       default OFF. On: the card and approval screens can take the buyer's acceptance of
 *                                 Pivota's Terms of Service and Privacy Policy (POST /agenpas/api/p/<id>/consent).
 *                                 Off: that route does not exist (the host guard refuses it) and the page is as before.
 *   AGENPAS_INTERNAL_CONSENT_KEY  the dedicated key (X-Internal-Key, at least 32 characters) for the backend's internal
 *                                 consent write. Separate from the read key. Missing or short: every write unavailable.
 *   AGENPAS_LEGAL_HOSTS           comma-separated exact host names the terms / privacy links may point at; default
 *                                 `pivota.cc`. A link on any other host (or not https) is dropped: no consent offered.
 *   AGENPAS_RAILS                 comma-separated rails links are minted for; default `a2a`. `reap` is honoured ONLY
 *                                 while AGENPAS_CONSENT_ENABLED is on (enforced here, not by convention): a Reap buyer
 *                                 must always be able to accept the terms on our page before Reap's.
 */

const platform = require('../config/platform');

const TRUTHY = new Set(['1', 'true', 'on', 'yes']);
const MIN_SECRET_CHARS = 32;
const MAX_TTL_SECONDS = 30 * 60;
const MIN_TTL_SECONDS = 60;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function on(env, name) {
  return TRUTHY.has(String(env[name] || '').trim().toLowerCase());
}

function isEnabled(env = process.env) {
  return on(env, 'AGENPAS_ENABLED');
}

/** The link secret, or null when absent or too short (the feature then refuses). Never logged. */
function linkSecret(env = process.env) {
  const raw = String(env.AGENPAS_LINK_SECRET || '');
  return raw.length >= MIN_SECRET_CHARS ? raw : null;
}

function linkTtlSeconds(env = process.env) {
  const n = Number.parseInt(String(env.AGENPAS_LINK_TTL_SECONDS || ''), 10);
  if (!Number.isFinite(n) || n <= 0) return MAX_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, n));
}

/** The public origin links are minted for: `https://host[:port]` with no path, or null. */
function publicBaseUrl(env = process.env) {
  const raw = String(env.AGENPAS_PUBLIC_BASE_URL || '').trim();
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const localDev = devFixturesEnabled(env) && u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  if (u.protocol !== 'https:' && !localDev) return null;
  if (u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) return null;
  return u.origin;
}

/** The exact host names a hosted page may be on (lower-case, no trailing dot). Empty = refuse all. */
function hostedHosts(env = process.env) {
  return String(env.AGENPAS_HOSTED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter((h) => HOST_RE.test(h));
}

/** Whole minutes of link lifetime, for the buyer- and agent-facing copy (at least 1). */
function linkTtlMinutes(env = process.env) {
  return Math.max(1, Math.floor(linkTtlSeconds(env) / 60));
}

/** The dedicated backend key for the internal buyer read, or '' (never logged). */
function internalReadKey(env = process.env) {
  return String(env.AGENPAS_INTERNAL_READ_KEY || '').trim();
}

function collectShipping(env = process.env) {
  return isEnabled(env) && on(env, 'AGENPAS_COLLECT_SHIPPING');
}

/** The card choice: only with the consent flag on too (the backend takes the card only after the approval terms). */
function cardPicker(env = process.env) {
  return isEnabled(env) && on(env, 'AGENPAS_CARD_PICKER_ENABLED') && consentEnabled(env);
}

/** The buyer's cancel: a purchase nothing was paid on can be ended from its page. */
function buyerCancel(env = process.env) {
  return isEnabled(env) && on(env, 'AGENPAS_BUYER_CANCEL_ENABLED');
}

/** The chat may add the email and address to an open purchase: only while the buyer sees both and can change them there. */
function chatDelivery(env = process.env) {
  return deliveryChange(env) && on(env, 'AGENPAS_CHAT_DELIVERY_ENABLED');
}

/** The remembered browser (browserMemory.js): only where a saved card can be chosen. */
function browserMemory(env = process.env) {
  return cardPicker(env) && on(env, 'AGENPAS_BROWSER_MEMORY_ENABLED');
}

/**
 * The Shop Pay rail's page steps (ADR-036 D1): the Shop sign-in, the review and the Pay tap. Needs the consent page
 * too (the sign-in is a consent step). Off: no route, no screen, no link minted for an `sp_` purchase.
 */
function shopPay(env = process.env) {
  return isEnabled(env) && on(env, 'AGENPAS_SHOP_PAY_ENABLED') && consentEnabled(env);
}

/** The address before the approval (docs/agenpas.md, "Ship to"). */
function shipTo(env = process.env) {
  return isEnabled(env) && on(env, 'AGENPAS_SHIP_TO_ENABLED');
}

/** The buyer corrects the email and address before the approval: only where both are shown and the page asks for the approval. */
function deliveryChange(env = process.env) {
  return shipTo(env) && cardPicker(env) && on(env, 'AGENPAS_DELIVERY_CHANGE_ENABLED');
}

/**
 * The product-link purchase path is on (the gateway's AGENT_PURCHASE_LINK_ENABLED with the orchestrated tool and its
 * get_order read: the same rule as mcp-server/src/orchestratedPurchaseTool.js `productLinkPurchaseEnabled`). The
 * page's reconciliation hold (view.js `reconciliationHold`: poll only on `reconciliation_required` or
 * `retry_allowed: false`) is applied only while this is on; off, the page reads every purchase exactly as before.
 */
function urlPurchaseEnabled(env = process.env) {
  return on(env, 'AGENT_PURCHASE_LINK_ENABLED') && on(env, 'ORCHESTRATED_PURCHASE_TOOL_ENABLED')
    && on(env, 'AGENT_PURCHASE_ORDER_READ_ENABLED');
}

function embedHostedPages(env = process.env) {
  return on(env, 'AGENPAS_EMBED_HOSTED_PAGES');
}

/** True only off every managed platform AND outside production: the fixture mode can never arm in a deploy. */
function devFixturesAllowed(env = process.env) {
  try {
    if (platform.isManagedPlatform(env) || platform.isProduction(env)) return false;
  } catch {
    return false;
  }
  return true;
}

function devFixturesEnabled(env = process.env) {
  return on(env, 'AGENPAS_DEV_FIXTURES') && devFixturesAllowed(env);
}

function consentEnabled(env = process.env) {
  return on(env, 'AGENPAS_CONSENT_ENABLED');
}

/** The Shop Pay rail's sign-in key (its two backend routes only), or '' when absent or too short (never logged). */
function shopPayLoginKey(env = process.env) {
  const raw = String(env.AGENPAS_SHOP_PAY_LOGIN_KEY || '').trim();
  return raw.length >= MIN_SECRET_CHARS ? raw : '';
}

/** The Shop Pay rail's review + Pay key (its two backend routes only), or '' when absent or too short (never logged). */
function shopPayCheckoutKey(env = process.env) {
  const raw = String(env.AGENPAS_SHOP_PAY_CHECKOUT_KEY || '').trim();
  return raw.length >= MIN_SECRET_CHARS ? raw : '';
}

/** The dedicated backend key for the internal consent write, or '' when absent or too short (never logged). */
function internalConsentKey(env = process.env) {
  const raw = String(env.AGENPAS_INTERNAL_CONSENT_KEY || '').trim();
  return raw.length >= MIN_SECRET_CHARS ? raw : '';
}

const DEFAULT_LEGAL_HOSTS = Object.freeze(['pivota.cc']);

/** The exact host names the terms and privacy links may be on (lower-case, no trailing dot). Default pivota.cc. */
function legalHosts(env = process.env) {
  const raw = String(env.AGENPAS_LEGAL_HOSTS || '').trim();
  if (!raw) return [...DEFAULT_LEGAL_HOSTS];
  return raw.split(',').map((h) => h.trim().toLowerCase().replace(/\.$/, '')).filter((h) => HOST_RE.test(h));
}

const KNOWN_RAILS = Object.freeze(['a2a', 'reap', 'shop_pay']);

// One warning per distinct unusable AGENPAS_RAILS value per process (the value is a flag, never a secret).
const railsWarned = new Set();
function warnRailsOnce(raw) {
  if (railsWarned.has(raw) || railsWarned.size > 32) return;
  railsWarned.add(raw);
  try {
    // eslint-disable-next-line global-require
    require('../logger').warn({ event: 'agenpas_config', outcome: 'rails_fallback', agenpas_rails: raw.slice(0, 64) },
      'AGENPAS_RAILS names no rail that can be served; links are minted for a2a only');
  } catch {
    // A logger fault never changes the answer.
  }
}

/**
 * The rails AgenPas links are minted for. Default (unset or blank) ['a2a'], exactly as before this flag. `reap` is
 * dropped unless AGENPAS_CONSENT_ENABLED is on: Reap's production rule is that the buyer accepts the terms on our page.
 * A value that leaves NO rail (a typo, or `reap` alone with consent off) falls back to ['a2a'], with one warning: a2a
 * is never dropped silently. It is dropped only by a list that names another servable rail and not a2a.
 */
function rails(env = process.env, warn = warnRailsOnce) {
  const raw = String(env.AGENPAS_RAILS || '').trim().toLowerCase();
  if (!raw) return ['a2a'];
  const listed = [...new Set(raw.split(',').map((r) => r.trim()).filter((r) => KNOWN_RAILS.includes(r)))];
  // `shop_pay` (ADR-036) only with its own page flag on (shopPay: which needs the consent page too).
  const out = listed.filter((r) => (r !== 'reap' || consentEnabled(env)) && (r !== 'shop_pay' || shopPay(env)));
  if (out.length > 0) return out;
  if (typeof warn === 'function') warn(raw);
  return ['a2a'];
}

/**
 * The switches that shape the buyer page's view (which screen it shows), read from the environment. The page adds
 * its per-request options; the chat card reads these alone to name the screen a new link opens on.
 */
function viewFlags(env = process.env) {
  return {
    hostedHosts: hostedHosts(env),
    embed: embedHostedPages(env),
    collectShipping: collectShipping(env),
    // Only while the flag is on: off, the projection is called exactly as before.
    ...(consentEnabled(env) ? { consentEnabled: true, legalHosts: legalHosts(env) } : {}),
    ...(cardPicker(env) ? { cardPicker: true } : {}),
    ...(buyerCancel(env) ? { buyerCancel: true } : {}),
    ...(deliveryChange(env) ? { deliveryChange: true } : {}),
    ...(shopPay(env) ? { shopPay: true } : {}),
    // The reconciliation hold, only while the product-link path is on (urlPurchaseEnabled); off, as before.
    ...(urlPurchaseEnabled(env) ? { reconciliationHold: true } : {}),
  };
}

module.exports = {
  MAX_TTL_SECONDS,
  viewFlags,
  browserMemory,
  buyerCancel,
  cardPicker,
  shopPay,
  shopPayCheckoutKey,
  shopPayLoginKey,
  shipTo,
  collectShipping,
  MIN_SECRET_CHARS,
  consentEnabled,
  deliveryChange,
  chatDelivery,
  devFixturesAllowed,
  devFixturesEnabled,
  embedHostedPages,
  hostedHosts,
  internalConsentKey,
  internalReadKey,
  isEnabled,
  legalHosts,
  linkSecret,
  linkTtlMinutes,
  linkTtlSeconds,
  publicBaseUrl,
  rails,
  urlPurchaseEnabled,
};
