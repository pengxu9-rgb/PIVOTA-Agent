'use strict';

/*
 * THE LIVE LANE'S RULES FOR A LISTING'S LINK, IDS AND SELLER DOMAIN. Pure: strings in, strings or fixed reason codes
 * out; nothing is fetched, kept or logged, and a reason never carries the value it refuses.
 *
 *   parseLink(raw)        a product link the lane may use: https, no user info, no port, not an IP literal, a dotted host
 *   judgeUrl(raw)         that link as the judge is sent it: no query but one `variant=<digits>`, no fragment
 *   sameHost(a, b)        one host, a leading `www.` aside
 *   linkHostRelation(l, d) for a door link on ANOTHER host than the one the door was read at (`link_host`), what that
 *                         other host is to it, as one fixed code: same_domain | myshopify | shopify | other_domain |
 *                         domain_unread. Counted only; it refuses nothing and is never logged as a host
 *   storeId(raw, kind)    a Shopify id's bare number and the SHAPE it came in. A UPID (`gid://shopify/p/...`, what the
 *                         Global Catalog names a product by) clusters several sellers and is never a store's product id
 *   sellerDomainKey(host) the seller's registrable domain, only when BOTH backend rules read it the same way: the
 *                         admission's (./sellerRegistrableHost.js) and lane-pointers' (below). Lane-pointers refuses a
 *                         whole request for one domain that is not registrable by its own rule, so a domain the two
 *                         read differently is never sent
 */

const { sellerRegistrableHost } = require('./sellerRegistrableHost');

const MAX_LINK_LENGTH = 4096;
// Whitespace, a control character or a backslash: a URL parser would repair it, so it is refused instead.
const UNSAFE_LINK_RE = /[\s\u0000-\u001f\u007f\\]/;
const AUTHORITY_RE = /^https:\/\/([^/?#]*)/i;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An IPv4 or bracketed IPv6 literal, as WHATWG URL.hostname spells one (127.1 and 0x7f.1 become dotted quads). */
function isIpHost(host) {
  return host.startsWith('[') || /^[0-9]+(?:\.[0-9]+)*$/.test(host);
}

/** { host, url } for a link the lane may use, else { problem } (a fixed code). */
function parseLink(raw) {
  if (typeof raw !== 'string' || raw === '') return { problem: 'link_missing' };
  if (raw.length > MAX_LINK_LENGTH || UNSAFE_LINK_RE.test(raw)) return { problem: 'link_unreadable' };
  const authority = AUTHORITY_RE.exec(raw);
  if (!authority) return { problem: 'link_not_secure' };
  let url;
  try { url = new URL(raw); } catch { return { problem: 'link_unreadable' }; }
  // Read from the text as well: the parser drops an empty user name and the scheme's own port.
  if (url.username || url.password || authority[1].includes('@')) return { problem: 'link_user_info' };
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (isIpHost(host)) return { problem: 'link_ip' };
  if (url.port || authority[1].includes(':')) return { problem: 'link_port' };
  if (!HOST_RE.test(host)) return { problem: 'link_unreadable' };
  return { host, url };
}

/** The link with every query parameter but one all-digit `variant` removed, and no fragment; null when unusable. */
function judgeUrl(raw) {
  const link = parseLink(raw);
  if (link.problem) return null;
  const variants = link.url.searchParams.getAll('variant');
  const variant = variants.length === 1 && /^[0-9]{1,20}$/.test(variants[0]) ? variants[0] : null;
  return `https://${link.host}${link.url.pathname}${variant ? `?variant=${variant}` : ''}`;
}

const bareHost = (host) => String(host || '').toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');

function sameHost(a, b) {
  const one = bareHost(a);
  return one !== '' && one === bareHost(b);
}

// A gid's number, with whatever query the catalog hung on it (`?shcgid=..&shclid=..`), or bare digits.
const STORE_ID_RES = Object.freeze({
  Product: /^(gid:\/\/shopify\/Product\/)?([0-9]{1,20})(\?.*)?$/,
  ProductVariant: /^(gid:\/\/shopify\/ProductVariant\/)?([0-9]{1,20})(\?.*)?$/,
});

/** { id, shape }: the bare number (null when there is none we may use) and the shape the id came in. */
function storeId(raw, kind) {
  let s = '';
  if (typeof raw === 'string') s = raw.trim();
  else if (Number.isSafeInteger(raw) && raw > 0) s = String(raw);
  if (!s) return { id: null, shape: 'missing' };
  if (/^gid:\/\/shopify\/p\//i.test(s)) return { id: null, shape: 'upid' };
  const m = STORE_ID_RES[kind].exec(s);
  if (!m) return { id: null, shape: 'other' };
  const [, prefix, number, query] = m;
  if (!prefix && query) return { id: null, shape: 'other' };
  if (number.startsWith('0')) return { id: null, shape: 'leading_zero' };
  if (!prefix) return { id: number, shape: 'digits' };
  return { id: number, shape: query ? 'gid_query' : 'gid' };
}

/*
 * Lane-pointers reads a seller domain with the backend's services.seller_identity.etld1, whose suffix set is
 * brand_claim_service._PUBLIC_SUFFIXES alone (the admission's adds the shared hosts). A copy: it is held equal to the
 * backend by the recorded answers of its own registrable_seller_domain (tests/fixtures/liveLane/pointers_answers.json).
 */
const POINTERS_SUFFIXES = Object.freeze(new Set([
  'myshopify.com', 'shopify.com', 'wixsite.com', 'bigcartel.com', 'squarespace.com',
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.au', 'net.au', 'org.au',
  'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.my', 'com.ph', 'com.sg', 'com.tr', 'com.tw',
  'co.id', 'co.il', 'co.in', 'co.nz', 'co.th', 'co.za',
]));
// The backend's lane-pointers also asks for a top-level label that starts with a letter, and no internal name.
const POINTERS_TLD_RE = /^(?!(?:local|internal|localhost|lan|arpa)$)[a-z][a-z0-9-]*$/;

/** Is `domain` its own registrable domain by lane-pointers' rule? */
function pointersRegistrable(domain) {
  const labels = domain.split('.');
  const lastTwo = labels.slice(-2).join('.');
  const registrable = labels.length >= 3 && POINTERS_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
  return registrable === domain && POINTERS_TLD_RE.test(labels[labels.length - 1]);
}

/** The seller's registrable domain both backend rules agree on, or null. */
function sellerDomainKey(host) {
  const domain = sellerRegistrableHost(host);
  if (!domain || !HOST_RE.test(domain) || domain.startsWith('www.')) return null;
  return pointersRegistrable(domain) ? domain : null;
}

/*
 * WHAT A DOOR LINK'S OTHER HOST IS (recall run 1, 2026-12-10: four brands' own stores were refused `link_host` on every
 * listing, and the line could not say which link or why). `linkHost` is the link's host, `doorHost` the host the door
 * was read at; called only when they are not sameHost. In this order:
 *   myshopify      the link is on a *.myshopify.com store name
 *   shopify        the link is on Shopify's own hosts (shopify.com, shop.app, or a name under them)
 *   same_domain    both read as ONE seller domain (a subdomain either way: checkout.<d>, shop.<d>, en-us.<d>)
 *   domain_unread  either host has no seller domain both backend rules agree on (sellerDomainKey)
 *   other_domain   two seller domains
 */
const LINK_HOST_RELATIONS = Object.freeze(['same_domain', 'myshopify', 'shopify', 'other_domain', 'domain_unread']);
const SHOPIFY_OWN = Object.freeze(['shopify.com', 'shop.app']);

function linkHostRelation(linkHost, doorHost) {
  const link = bareHost(linkHost);
  if (link.endsWith('.myshopify.com')) return 'myshopify';
  if (SHOPIFY_OWN.some((d) => link === d || link.endsWith(`.${d}`))) return 'shopify';
  const linkDomain = sellerDomainKey(link);
  const doorDomain = sellerDomainKey(doorHost);
  if (!linkDomain || !doorDomain) return 'domain_unread';
  return linkDomain === doorDomain ? 'same_domain' : 'other_domain';
}

/*
 * MAY A DOOR'S PAGE LINK ON ANOTHER HOST PASS (getOffersLiveShadow's page-link rule, LIVE_LANE_PAGE_LINK_RULE=same_domain;
 * owner 2026-12-10)? Only when linkHostRelation is `same_domain` AND one of the two hosts IS that registrable domain
 * (www. aside): shop.<d> with <d>, either way round. Two subdomains never pass. The suffix lists behind sellerDomainKey
 * do not know every PRIVATE (shared-host) suffix: zqa.pages.dev and zqb.pages.dev, or two blogspot.com names, read as
 * one domain (`pages.dev`), so two TENANTS of a shared host would read as one seller. Neither tenant is ever the
 * registrable domain itself, so this refuses them.
 */
function pageOnDoorDomain(linkHost, doorHost) {
  if (linkHostRelation(linkHost, doorHost) !== 'same_domain') return false;
  const domain = sellerDomainKey(doorHost);
  return bareHost(linkHost) === domain || bareHost(doorHost) === domain;
}

module.exports = {
  parseLink, judgeUrl, sameHost, storeId, sellerDomainKey, linkHostRelation, pageOnDoorDomain, HOST_RE, POINTERS_SUFFIXES,
  LINK_HOST_RELATIONS,
};
