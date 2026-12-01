'use strict';

/*
 * THE LIVE LANE'S OWN READ OF A SELLER HOST'S REGISTRABLE DOMAIN, used as a fence only: the MCP endpoint a seller's
 * profile names must be on the seller's host or under this domain (./sellerDoorFacts.js endpointOnSeller). It is not a
 * seller key: the backend computes those (services/seller_admission). It exists so the shared
 * src/services/offerSellerIdentity.js registrableBase, which seller identity, attribution, dedupe and cache keys read,
 * stays exactly as it is.
 *
 * It follows the backend's seller key (services/seller_admission/domain.py seller_registrable_domain, i.e.
 * seller_identity.etld1 with its plausibility check) as far as a fence needs:
 *   - one leading `www.` off, lower case, no trailing dot;
 *   - three or more labels whose last two are in SELLER_SUFFIXES: the last three (a tenant of a shared host, or a name
 *     under a registry suffix, is its own registrable name: example.vercel.app, example.com.ar); else the last two;
 *   - no answer (null) when the result's first label is a generic second-level label (com, co, net, ...: an uncurated
 *     registry suffix such as example.com.pe), when the result is itself in SELLER_SUFFIXES (a suffix given alone), or
 *     when the last label is all digits (an IPv4 address).
 *
 * SELLER_SUFFIXES is a copy of the backend's services/seller_admission/domain.py SELLER_SUFFIXES (P1):
 * brand_claim_service._PUBLIC_SUFFIXES (platforms such as myshopify.com, and the registry suffixes co.uk, com.au,
 * co.jp, ... the backend handles) plus deal_code_capture_writer.EXTRA_SHARED_HOSTS (vercel.app, github.io, com.ar,
 * com.vn, ...). Keep the two equal: no cross-repo pin exists yet.
 */

const SELLER_SUFFIXES = Object.freeze(new Set([
  'ac.jp', 'ac.uk', 'bigcartel.com', 'co.id', 'co.il', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.th', 'co.uk', 'co.za',
  'com.ar', 'com.au', 'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.my', 'com.ph', 'com.sg', 'com.tr', 'com.tw',
  'com.vn', 'company.site', 'github.io', 'go.jp', 'go.kr', 'gov.uk', 'herokuapp.com', 'me.uk', 'mybigcommerce.com',
  'myshopify.com', 'ne.jp', 'ne.kr', 'net.au', 'netlify.app', 'or.jp', 'or.kr', 'org.au', 'org.uk', 'shop.app',
  'shopify.com', 'shopifypreview.com', 'square.site', 'squarespace.com', 'vercel.app', 'wixsite.com',
]));

/** The backend's generic second-level labels (services/seller_identity._GENERIC_SECOND_LEVEL_LABELS). */
const GENERIC_SECOND_LEVEL_LABELS = Object.freeze(new Set([
  'com', 'co', 'net', 'org', 'edu', 'gov', 'ac', 'or', 'ne', 'mil', 'int', 'gob',
]));

/** The registrable domain of a seller host for the endpoint fence, or null when it has none. */
function sellerRegistrableHost(host) {
  let h = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (h.startsWith('www.')) h = h.slice(4);
  const labels = h.split('.');
  if (labels.length < 2 || labels.some((l) => !l)) return null;
  const lastTwo = labels.slice(-2).join('.');
  const reg = labels.length >= 3 && SELLER_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
  if (GENERIC_SECOND_LEVEL_LABELS.has(reg.split('.')[0])) return null;
  if (SELLER_SUFFIXES.has(reg) || /^[0-9]+$/.test(labels[labels.length - 1])) return null;
  return reg;
}

module.exports = { sellerRegistrableHost, SELLER_SUFFIXES, GENERIC_SECOND_LEVEL_LABELS };
