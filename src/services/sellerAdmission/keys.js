'use strict';
/**
 * ADR-033 seller admission (phase 1, PR P2): the gateway twin of the backend's two key functions.
 *
 *   sellerBrandKey(raw)                  services/seller_admission/brand_key.py  seller_brand_key
 *   sellerRegistrableDomain(hostOrUrl)   services/seller_admission/domain.py     seller_registrable_domain
 *   isInternationalDomain(value)         services/seller_admission/domain.py     is_international_domain
 *
 * Each key exists three times: the backend's Python (the authority), its database copy in the backend's
 * migration 303, and this file. The three are held together by one case file,
 * tests/fixtures/seller_admission_key_cases_v1.json, copied byte for byte from the backend and pinned there and
 * here by the same sha256 (tests/seller_admission_keys.node.test.cjs). A key change is a change to that file;
 * this file follows it. The suffix sets, the generic labels and the brand suffix tokens are pinned by the same
 * digests the backend's tests/test_seller_admission_keys.py holds.
 *
 * Nothing calls this yet (the callers are P5). Nothing here changes what is served.
 *
 * THE BRAND KEY (S1, Amendment 3 item 7)
 * --------------------------------------
 *     step(raw)           = NFKC(normalize_brand(NFKC(raw without ™))), '' read as null
 *     sellerBrandKey(raw) = step(raw), kept only when step(step(raw)) === step(raw); else null
 *
 * In the Python's order: "™" is removed BEFORE NFKC (NFKC spells it "TM"); then NFKC; then the catalog_identity
 * normalize_brand (str.strip, str.lower, "®" and "™" removed, "(r)"/"(tm)" removed, trailing company-suffix
 * tokens popped, whitespace collapsed); then NFKC again (lower-casing NFKC text can leave text that is not NFKC).
 * Lower case, NOT case folding: "ß" stays "ß". `String.prototype.toLowerCase` is the root-locale full mapping,
 * like `str.lower`: a capital sigma ending a word becomes "ς", U+0130 becomes "i" + U+0307. Never
 * `toLocaleLowerCase`: a Turkish locale would lower "I" to dotless "ı".
 *
 * Every whitespace step uses PYTHON whitespace (contentKey.js's pythonSplit / pythonStrip, built from the
 * Python-derived table), never JS `\s`: they differ on U+FEFF, U+0085 and U+001C-001F.
 *
 * NOT offerSellerIdentity.normalizeBrand: it empties every non-Latin name.
 *
 * THE SELLER KEY (S1)
 * -------------------
 *     sellerRegistrableDomain(x) = the registrable domain of x by seller_identity.etld1's rule, with SELLER_SUFFIXES
 *                                  (the public suffixes plus the shared hosts) as its suffix set, kept only when
 *                                  plausible (first label not a generic registry label), not itself a suffix, its
 *                                  last label not all digits, and its own key
 *
 * The host is taken exactly as brand_claim_service.normalize_host takes it, INCLUDING the parts of Python's
 * urllib.parse.urlsplit (3.11) that decide the netloc: the scheme rule, the C0/space lstrip, the removal of tab,
 * CR and LF, the bracket checks (with ipaddress.ip_address's rules) and the NFKC netloc check. Where urlsplit
 * raises ValueError, the Python key is None (and is_international_domain falls back to the raw text), so this
 * file throws and catches the same cases.
 *
 * NOT `new URL()` and NOT the gateway's `registrableBase`. `new URL()` rewrites a Unicode host to punycode and
 * the case file keeps it in Unicode ("bücher-alpha.example"), as the Python does; it also refuses or rewrites
 * inputs urlsplit accepts. `registrableBase` folds a platform tenant ("x.myshopify.com") to the platform.
 *
 * International domains stay as given: a Unicode host keys in Unicode, a punycode host keys in punycode
 * (Amendment 3 item 8 refuses an exclusion for either in phase 1; isInternationalDomain finds them).
 *
 * UNICODE VERSIONS. Node's ICU and the backend's Python (3.11, Unicode 14.0) agree on every code point assigned
 * in both; code points assigned after Unicode 14.0 may lower-case or NFKC-fold here and not there. No case in the
 * shared file uses one.
 */

const { pythonSplit, pythonStrip, PY_PAREN_MARK_RE, PY_WS_RUN_RE } = require('../contentKey');

// ── the constants, as the backend spells them ─────────────────────────────────────────────────────────────

/** brand_claim_service._PUBLIC_SUFFIXES. */
const PUBLIC_SUFFIXES = Object.freeze([
  'myshopify.com', 'shopify.com', 'wixsite.com', 'bigcartel.com', 'squarespace.com',
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.au', 'net.au', 'org.au',
  'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.my', 'com.ph',
  'com.sg', 'com.tr', 'com.tw',
  'co.id', 'co.il', 'co.in', 'co.nz', 'co.th', 'co.za',
]);

/** deal_code_capture_writer.EXTRA_SHARED_HOSTS: shared hosting platforms, suffixes for this key only. */
const SHARED_HOSTS = Object.freeze([
  'shop.app', 'square.site', 'mybigcommerce.com', 'shopifypreview.com', 'company.site',
  'github.io', 'vercel.app', 'herokuapp.com', 'netlify.app',
  'com.vn', 'com.ar',
]);

/** seller_admission.domain.SELLER_SUFFIXES: the public suffixes plus the shared hosts. */
const SELLER_SUFFIXES = Object.freeze(Array.from(new Set([...PUBLIC_SUFFIXES, ...SHARED_HOSTS])));

/** seller_identity._GENERIC_SECOND_LEVEL_LABELS: a registrable whose first label is one of these is a suffix. */
const GENERIC_SECOND_LEVEL_LABELS = Object.freeze([
  'com', 'co', 'net', 'org', 'edu', 'gov', 'ac', 'or', 'ne', 'mil', 'int', 'gob',
]);

/** catalog_identity._BRAND_SUFFIX_TOKENS, in its order. The token walk compares each with ".," stripped. */
const BRAND_SUFFIX_TOKENS = Object.freeze([
  'inc', 'inc.',
  'llc', 'llc.',
  'ltd', 'ltd.',
  'corp', 'corp.',
  'co.', 'co',
  'company',
  '®', '™', '(r)', '(tm)',
]);

/** brand_key.PRE_NFKC_MARKS: removed before NFKC, which would turn them into letters. */
const PRE_NFKC_MARKS = Object.freeze(['™']);

/** brand_key.WILDCARD_BRAND: the brand key meaning every brand. */
const WILDCARD_BRAND = '*';

const SELLER_SUFFIX_SET = new Set(SELLER_SUFFIXES);
const GENERIC_LABEL_SET = new Set(GENERIC_SECOND_LEVEL_LABELS);

/** Python `s.rstrip(chars)`. */
function rstripChars(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

const BRAND_SUFFIX_STRIPPED = new Set(BRAND_SUFFIX_TOKENS.map((t) => rstripChars(t, '.,')));

// ── the brand key ─────────────────────────────────────────────────────────────────────────────────────────

/** catalog_identity.normalize_brand, with its whole token tuple. */
function catalogNormalizeBrand(brand) {
  if (typeof brand !== 'string' || !brand) return '';
  let text = pythonStrip(brand).toLowerCase();
  for (const mark of ['®', '™']) text = text.split(mark).join('');
  text = text.replace(PY_PAREN_MARK_RE, ' ');
  const tokens = pythonSplit(text);
  while (tokens.length > 0 && BRAND_SUFFIX_STRIPPED.has(rstripChars(tokens[tokens.length - 1], '.,'))) {
    tokens.pop();
  }
  return pythonStrip(tokens.join(' ').replace(PY_WS_RUN_RE, ' '));
}

function brandKeyStep(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw;
  for (const mark of PRE_NFKC_MARKS) text = text.split(mark).join('');
  const key = catalogNormalizeBrand(text.normalize('NFKC')).normalize('NFKC');
  return key || null;
}

/** The brand key of `raw`, or null when nothing is left (no admission is written or read for it). */
function sellerBrandKey(raw) {
  const key = brandKeyStep(raw);
  if (key === null || brandKeyStep(key) !== key) return null;
  return key;
}

// ── urllib.parse.urlsplit (Python 3.11), the parts that decide the netloc ─────────────────────────────────

/** Where Python raises ValueError. Caught here exactly where the backend catches it. */
class PythonValueError extends Error {}

const IPV4_OCTET_RE = /^[0-9]+$/;
const HEX_DIGITS_RE = /^[0-9a-fA-F]*$/;

/** ipaddress.IPv4Address(str): true when valid. */
function isPythonIpv4(text) {
  if (text.includes('/') || !text) return false;
  const octets = text.split('.');
  if (octets.length !== 4) return false;
  for (const octet of octets) {
    if (!octet || !IPV4_OCTET_RE.test(octet) || octet.length > 3) return false;
    if (octet !== '0' && octet[0] === '0') return false;
    if (Number.parseInt(octet, 10) > 255) return false;
  }
  return true;
}

/** Python `s.split(sep, maxsplit)`: the remainder stays in the last part. */
function pythonSplitMax(text, sep, maxsplit) {
  const parts = [];
  let rest = text;
  while (parts.length < maxsplit) {
    const at = rest.indexOf(sep);
    if (at < 0) break;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + sep.length);
  }
  parts.push(rest);
  return parts;
}

/** ipaddress.IPv6Address(str): true when valid. */
function isPythonIpv6(text) {
  if (text.includes('/')) return false;
  const pct = text.indexOf('%');
  let addr = text;
  if (pct >= 0) {
    const scope = text.slice(pct + 1);
    if (!scope || scope.includes('%')) return false;
    addr = text.slice(0, pct);
  }
  if (!addr || Array.from(addr).length > 45) return false;
  const HEXTETS = 8;
  const parts = pythonSplitMax(addr, ':', HEXTETS + 1);
  if (parts.length < 3) return false;
  if (parts[parts.length - 1].includes('.')) {
    if (!isPythonIpv4(parts.pop())) return false;
    parts.push('0', '0'); // two valid hextets in place of the IPv4 tail
  }
  if (parts.length > HEXTETS + 1) return false;
  let skip = null;
  for (let i = 1; i < parts.length - 1; i += 1) {
    if (!parts[i]) {
      if (skip !== null) return false;
      skip = i;
    }
  }
  let hi;
  let lo;
  if (skip !== null) {
    hi = skip;
    lo = parts.length - skip - 1;
    if (!parts[0]) {
      hi -= 1;
      if (hi) return false;
    }
    if (!parts[parts.length - 1]) {
      lo -= 1;
      if (lo) return false;
    }
    if (HEXTETS - (hi + lo) < 1) return false;
  } else {
    if (parts.length !== HEXTETS || !parts[0] || !parts[parts.length - 1]) return false;
    hi = parts.length;
    lo = 0;
  }
  const parsed = [...parts.slice(0, hi), ...(lo ? parts.slice(-lo) : [])];
  // _parse_hextet: hex digits only, at most 4, and int('', 16) raises.
  return parsed.every((h) => h !== '' && HEX_DIGITS_RE.test(h) && h.length <= 4);
}

/** urllib.parse._check_bracketed_host. */
function checkBracketedHost(hostname) {
  if (hostname.startsWith('v')) {
    // re.match(r"\Av[a-fA-F0-9]+\..+\Z"): Python's "." is anything but "\n".
    if (!/^v[a-fA-F0-9]+\.[^\n]+$/u.test(hostname)) throw new PythonValueError('IPvFuture address is invalid');
    return;
  }
  if (isPythonIpv4(hostname)) throw new PythonValueError('An IPv4 address cannot be in brackets');
  if (!isPythonIpv6(hostname)) throw new PythonValueError('does not appear to be an IPv4 or IPv6 address');
}

/** urllib.parse._check_bracketed_netloc. */
function checkBracketedNetloc(netloc) {
  const hostAndPort = netloc.slice(netloc.lastIndexOf('@') + 1); // rpartition('@')[2]
  const open = hostAndPort.indexOf('[');
  let hostname;
  if (open >= 0) {
    if (open > 0) throw new PythonValueError('Invalid IPv6 URL');
    const bracketed = hostAndPort.slice(open + 1);
    const close = bracketed.indexOf(']');
    hostname = close >= 0 ? bracketed.slice(0, close) : bracketed;
    const port = close >= 0 ? bracketed.slice(close + 1) : '';
    if (port && !port.startsWith(':')) throw new PythonValueError('Invalid IPv6 URL');
  } else {
    const colon = hostAndPort.indexOf(':');
    hostname = colon >= 0 ? hostAndPort.slice(0, colon) : hostAndPort;
  }
  checkBracketedHost(hostname);
}

/** urllib.parse._checknetloc: a non-ASCII netloc whose NFKC grows a URL delimiter is refused. */
function checkNetloc(netloc) {
  if (!netloc || !/[^\u0000-\u007f]/u.test(netloc)) return;
  const n = netloc.replace(/[@:#?]/g, '');
  const n2 = n.normalize('NFKC');
  if (n === n2) return;
  for (const c of '/?#@:') {
    if (n2.includes(c)) throw new PythonValueError('netloc contains invalid characters under NFKC normalization');
  }
}

const SCHEME_RE = /^[A-Za-z0-9+\-.]*$/;

/** urlparse(url).netloc, for a url already lower-cased. Throws PythonValueError where urlsplit raises. */
function urlsplitNetloc(input) {
  let url = input.replace(/^[\u0000- ]+/, '').replace(/[\t\r\n]/g, '');
  const colon = url.indexOf(':');
  if (colon > 0 && /^[A-Za-z]/.test(url) && SCHEME_RE.test(url.slice(0, colon))) {
    url = url.slice(colon + 1);
  }
  let netloc = '';
  if (url.slice(0, 2) === '//') {
    let end = url.length;
    for (const c of '/?#') {
      const at = url.indexOf(c, 2);
      if (at >= 0) end = Math.min(end, at);
    }
    netloc = url.slice(2, end);
    const hasOpen = netloc.includes('[');
    const hasClose = netloc.includes(']');
    if (hasOpen !== hasClose) throw new PythonValueError('Invalid IPv6 URL');
    if (hasOpen && hasClose) checkBracketedNetloc(netloc);
  }
  checkNetloc(netloc);
  return netloc;
}

/** brand_claim_service.normalize_host: scheme, user info, port and path removed, lower case, one "www." off. */
function normalizeHost(value) {
  if (typeof value !== 'string' || !value) return '';
  let v = pythonStrip(value).toLowerCase();
  v = v.includes('://') ? urlsplitNetloc(v) : v.split('/')[0];
  const atParts = v.split('@');
  v = atParts[atParts.length - 1].split(':')[0];
  return v.startsWith('www.') ? v.slice(4) : v;
}

// ── the seller key ────────────────────────────────────────────────────────────────────────────────────────

/** domain.seller_host: stripped, trailing dots removed, then normalizeHost. null if none. */
function sellerHost(value) {
  if (typeof value !== 'string') return null;
  let host;
  try {
    host = normalizeHost(rstripChars(pythonStrip(value), '.'));
  } catch (err) {
    if (err instanceof PythonValueError) return null;
    throw err;
  }
  return host || null;
}

/** seller_identity._plausible_registrable. */
function plausibleRegistrable(registrable) {
  if (!registrable || !registrable.includes('.')) return false;
  return !GENERIC_LABEL_SET.has(registrable.slice(0, registrable.indexOf('.')));
}

const NUMERIC_LABEL_RE = /^[0-9]+$/;

function registrableStep(value) {
  const host = sellerHost(value);
  if (!host || !host.includes('.')) return null;
  const labels = host.split('.');
  const registrable = labels.length >= 3 && SELLER_SUFFIX_SET.has(labels.slice(-2).join('.'))
    ? labels.slice(-3).join('.')
    : labels.slice(-2).join('.');
  if (!plausibleRegistrable(registrable)) return null;
  const lastLabel = registrable.slice(registrable.lastIndexOf('.') + 1);
  if (SELLER_SUFFIX_SET.has(registrable) || NUMERIC_LABEL_RE.test(lastLabel)) return null;
  return registrable;
}

/** The registrable domain of a host or URL, or null when it has none we can stand behind. */
function sellerRegistrableDomain(hostOrUrl) {
  const registrable = registrableStep(hostOrUrl);
  if (registrable === null || registrableStep(registrable) !== registrable) return null;
  return registrable;
}

/** True when the host of `value` carries a non-ASCII character or an `xn--` (punycode) label. */
function isInternationalDomain(value) {
  if (typeof value !== 'string') return false;
  let host;
  try {
    host = normalizeHost(pythonStrip(value));
  } catch (err) {
    if (!(err instanceof PythonValueError)) throw err;
    host = pythonStrip(value).toLowerCase();
  }
  if (/[^\u0000-\u007f]/u.test(host)) return true;
  return host.split('.').some((label) => label.startsWith('xn--'));
}

module.exports = {
  PUBLIC_SUFFIXES,
  SHARED_HOSTS,
  SELLER_SUFFIXES,
  GENERIC_SECOND_LEVEL_LABELS,
  BRAND_SUFFIX_TOKENS,
  PRE_NFKC_MARKS,
  WILDCARD_BRAND,
  sellerBrandKey,
  sellerRegistrableDomain,
  isInternationalDomain,
  // The steps, exported for the pin tests only.
  _internals: Object.freeze({ catalogNormalizeBrand, normalizeHost, sellerHost, PythonValueError }),
};
