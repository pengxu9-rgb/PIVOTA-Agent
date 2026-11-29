'use strict';

/*
 * SELLER FULL CHECKS: S3's published legal identity, contact details, and shipping and returns policies (ADR-033
 * Amendment 1 item 2), gathered right after the answer from what the seller's own UCP door exposed, for the backend's
 * POST /internal/sellers/v1/full-checks. Each check is { found: true | null, source, read_at }:
 *
 *   found true   the door's own answer carries it; `source` is the link (https, lower-case host, no '%', query,
 *                fragment, user info or port), as the backend's evidence shape requires
 *   found null   the door does not say. The backend HOLDS the seller for a person on any null
 *
 * NEVER `found: false`. A door that does not carry a policy link is not evidence that the store has no policy, and
 * `false` WITHDRAWS an admission. Only a reader that can see a store's absence of a policy may say false; this one
 * cannot, so it never does.
 *
 * WHAT A SHOPIFY UCP DOOR EXPOSES, read from this repo's own docs, client code and captured answers only (nothing was
 * fetched to find out):
 *
 *   legal identity   NOTHING. The business profile at /.well-known/ucp (a captured search_catalog answer among this
 *                    repo's test fixtures carries one) has `ucp.version/services/capabilities/payment_handlers` and
 *                    signing keys; the
 *                    catalog answers carry products. A payment handler's config may name a `merchant_name` (Google
 *                    Pay's merchant_info), which is a payment display name, not a published legal identity, so it is
 *                    not read as one. Always null: every agent admission is held after its full checks.
 *   contact          NOTHING in the profile, the catalog or the checkout. Always null.
 *   shipping_policy  a checkout's `links` ([{type, url}], "Mandatory for legal": mcp-server/src/ucpCheckoutEscalation.js
 *   returns_policy   records the UCP 2026-04-08 schema) when a link of that type is there. The only well-known types the
 *                    repo records are privacy_policy and terms_of_service; a store MAY add others, so a link typed
 *                    shipping_policy / refund_policy (returns_policy, return_policy) is read when present. Absent: null.
 *                    The links come from a checkout answer the lane already holds: this module never creates a
 *                    checkout or a cart (both change the store's state) and makes no network call at all.
 *
 * So, honestly: with the door alone, legal identity and contact always come back unreadable, and the backend holds
 * every agent admission after the answer. Reading them needs a reader of the store's own pages (an S3 detector) or a
 * person's entry, which is not this module.
 */

const CHECKS = Object.freeze(['legal_identity', 'contact', 'shipping_policy', 'returns_policy']);

/** Link types a checkout's `links` may carry for each policy check. */
const LINK_TYPES = Object.freeze({
  shipping_policy: Object.freeze(['shipping_policy']),
  returns_policy: Object.freeze(['refund_policy', 'returns_policy', 'return_policy']),
});

/** What `source` says for a check the door does not expose (a token in the backend's evidence shape). */
const NOT_EXPOSED_SOURCE = 'ucp_door.not_exposed';
const LINKS_SOURCE = 'ucp_door.checkout_links';

const MAX_SOURCE_LENGTH = 512;
// No '%': percent-encoded text could carry an email address or a query (the backend refuses it too).
const PATH_RE = /^(\/[A-Za-z0-9._~/-]*)?$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A link as the backend's evidence takes it: https, lower-case host, no user info, port, query or fragment. */
function evidenceLink(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) return null;
  const path = u.pathname === '/' ? '/' : u.pathname;
  if (!PATH_RE.test(path)) return null;
  const out = `https://${host}${path}`;
  return out.length <= MAX_SOURCE_LENGTH ? out : null;
}

/** The checkout's links, of the shape UCP gives them. */
function linksOf(checkoutAnswer) {
  const holder = isPlainObject(checkoutAnswer) && isPlainObject(checkoutAnswer.checkout) ? checkoutAnswer.checkout : checkoutAnswer;
  const links = isPlainObject(holder) && Array.isArray(holder.links) ? holder.links : [];
  return links.filter((l) => isPlainObject(l) && typeof l.type === 'string' && typeof l.url === 'string');
}

/**
 * The full-check facts the door exposes.
 * @param {{ checkoutAnswer?: object, now?: () => number }} input  checkoutAnswer: a UCP checkout the lane already holds
 * @returns {{ legal_identity, contact, shipping_policy, returns_policy }} each { found: true|null, source, read_at }
 */
function gatherSellerFullChecks(input = {}) {
  const now = typeof input.now === 'function' ? input.now : Date.now;
  const readAt = new Date(now()).toISOString();
  const links = linksOf(input.checkoutAnswer);
  const out = {};
  for (const check of CHECKS) {
    const types = LINK_TYPES[check];
    let source = null;
    if (types) {
      for (const link of links) {
        if (!types.includes(link.type.trim().toLowerCase())) continue;
        source = evidenceLink(link.url);
        if (source) break;
      }
    }
    out[check] = source
      ? { found: true, source, read_at: readAt }
      : { found: null, source: types ? LINKS_SOURCE : NOT_EXPOSED_SOURCE, read_at: readAt };
  }
  return out;
}

module.exports = { gatherSellerFullChecks, evidenceLink, CHECKS, LINK_TYPES, NOT_EXPOSED_SOURCE, LINKS_SOURCE };
