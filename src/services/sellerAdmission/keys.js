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
 * Nothing calls this yet (the callers are P5), and no reader may compute a key with it where a stored mark or key
 * exists. Nothing here changes what is served.
 *
 * THE BRAND KEY (S1, Amendment 3 item 7), as the backend's brand_key.py
 * -------------------------------------------------------------------
 *     step(raw)           = NFKC(tail(normalize_brand(NFKC(raw without ™, ® and the invisible code points, its
 *                           blank ones as spaces)))), '' read as null
 *     sellerBrandKey(raw) = step(raw), kept only when step(step(raw)) === step(raw); else null; and null when raw
 *                           holds a version-dependent code point (below)
 *
 * normalize_brand is catalog_identity's (str.strip, str.lower, "®" and "™" removed, "(r)"/"(tm)" removed,
 * trailing company-suffix tokens popped, whitespace collapsed), given text whose whitespace runs are already one
 * space. `tail` takes the commas and company words still at the end, however many. Lower case, NOT case folding:
 * "ß" stays "ß". `String.prototype.toLowerCase` is the root-locale full mapping, like `str.lower`; never
 * `toLocaleLowerCase`. Every whitespace step uses PYTHON whitespace (contentKey.js's pythonSplit / pythonStrip),
 * never JS `\s`. NOT offerSellerIdentity.normalizeBrand: it empties every non-Latin name.
 *
 * VERSION-DEPENDENT CODE POINTS. A brand whose text holds a code point unassigned in Unicode 14.0 (less the invisible
 * ones and the noncharacters), or U+0295 or U+1171E (assigned, but their category moved later), gets null from
 * sellerBrandKey, and versionDependent(raw) is true. That null is NOT "no brand": NFKC, lower case and the final sigma
 * of such text can differ between this runtime, the backend's Python (Unicode 14.0) and its database, so no code copy
 * computes the key. A writer refuses it; a reader asks the database (seller_exclusion_for_row with the raw text),
 * within its budget, and treats the exclusion check as unreadable when it cannot (Amendment 3 item 6). The list is
 * generated from the Unicode tables (version_dependent_code_points_v1.json, pinned by sha256 in both repositories) and
 * checked against every newer version at hand; rerun the check when Node, Python, ICU or Postgres moves.
 *
 * THE SELLER KEY (S1), as the backend's domain.py
 * -----------------------------------------------
 *   * the host: trimmed (Python's whitespace and the other ASCII control characters), trailing dots off, trimmed,
 *     lower case, every backslash a slash; in a URL (a scheme of letters, digits, "+", "-", ".", starting with a
 *     letter, then "//") or after a leading "//" the text up to the first "/", "?" or "#", otherwise the same cut
 *     of the whole text; "://" without such a scheme, or a URL host holding "[" or "]", has none; longer than 1,024
 *     code points as cut: none; then the text after the last "@", before the first ":", trailing dots off, one
 *     "www." off; longer than 253: none;
 *   * etld1's rule over SELLER_SUFFIXES (the public suffixes and the shared hosts): three or more labels whose last
 *     two are a suffix give the last three, else the last two;
 *   * none when: the first label is a generic registry label, the result is a suffix, its last label is a number
 *     (decimal or 0x hexadecimal), it holds anything but a-z, 0-9, "-", "_" and ".", or its first label is empty;
 *   * and it must be its own key.
 * NOT `new URL()` (it rewrites a Unicode host to punycode) and NOT urllib's rules (they move with the Python
 * version), and NOT the gateway's `registrableBase` (it folds a platform tenant to the platform).
 *
 * isInternationalDomain reads the same host as the key, or the text itself where there is none: a non-ASCII
 * character or an "xn--" label wherever a label can start. Amendment 3 item 8 refuses an exclusion for either.
 */

const fs = require('node:fs');
const path = require('node:path');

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

/** brand_key.PRE_NFKC_MARKS: removed before NFKC, with the invisible characters. */
const PRE_NFKC_MARKS = Object.freeze(['™', '®']);

/** brand_key.WILDCARD_BRAND: the brand key meaning every brand. */
const WILDCARD_BRAND = '*';

/** brand_key.INVISIBLE_CODE_POINTS, (first, last): removed before NFKC. The case file holds the same list. */
const INVISIBLE_CODE_POINTS = Object.freeze([
  [0x0001, 0x0008], [0x000E, 0x001B], [0x007F, 0x0084], [0x0086, 0x009F], [0x00AD, 0x00AD], [0x034F, 0x034F],
  [0x061C, 0x061C], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x200B, 0x200F], [0x202A, 0x202E],
  [0x2060, 0x206F], [0xFE00, 0xFE0F], [0xFEFF, 0xFEFF], [0xFFF0, 0xFFFC], [0x1BCA0, 0x1BCA3], [0x1D173, 0x1D17A],
  [0xE0000, 0xE0FFF],
].map((pair) => Object.freeze(pair)));

/** brand_key.BLANK_CODE_POINTS: read as a space before NFKC (a browser draws a gap for each). */
const BLANK_CODE_POINTS = Object.freeze([0x2800, 0x3164, 0xFFA0]);

/** brand_key.TAIL_REVERSED: commas and company words at the end, matched on the reversed key. */
const TAIL_REVERSED = '^[ ,]*([.,]*(cni|cll|dtl|proc|oc|ynapmoc)[ ,]+)*';
const TAIL_RE = new RegExp(TAIL_REVERSED);

const SELLER_SUFFIX_SET = new Set(SELLER_SUFFIXES);
const GENERIC_LABEL_SET = new Set(GENERIC_SECOND_LEVEL_LABELS);

/** Python `s.rstrip(chars)`. */
function rstripChars(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

const BRAND_SUFFIX_STRIPPED = new Set(BRAND_SUFFIX_TOKENS.map((t) => rstripChars(t, '.,')));

// ── the version-dependent code points ─────────────────────────────────────────────────────────────────────

/**
 * Code points whose NFKC, lower case, combining class or effect on a final sigma can differ between the Unicode
 * versions the copies use (the backend's Python is Unicode 14.0, the version the rule is built on; its database's NFKC
 * and ICU; Node's ICU its own). A brand whose text holds one gets no key from this copy or the backend's: a write is
 * refused, and a reader asks the database (see versionDependent). Generated from the Unicode tables by the backend's
 * script; pinned here and there by its sha256.
 */
const VERSION_DEPENDENT = JSON.parse(fs.readFileSync(path.join(__dirname, 'version_dependent_code_points_v1.json'), 'utf8'));
const VD_STARTS = Int32Array.from(VERSION_DEPENDENT.ranges, ([a]) => Number.parseInt(a, 16));
const VD_ENDS = Int32Array.from(VERSION_DEPENDENT.ranges, ([, b]) => Number.parseInt(b, 16));

function isVersionDependentCodePoint(cp) {
  let lo = 0;
  let hi = VD_STARTS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < VD_STARTS[mid]) hi = mid - 1;
    else if (cp > VD_ENDS[mid]) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * True when `raw` holds a version-dependent code point, read on the raw text (before NFKC, which on a newer
 * Unicode would already have folded it away). For such a brand, sellerBrandKey gives null, and null here does NOT
 * mean "no brand": a reader must ask the database for the exclusion, and treat the check as unreadable when it
 * cannot (ADR-033 Amendment 3 item 6). Never read null as "matches only the wildcard".
 */
function versionDependent(raw) {
  if (typeof raw !== 'string') return false;
  for (const ch of raw) {
    if (isVersionDependentCodePoint(ch.codePointAt(0))) return true;
  }
  return false;
}

// ── the brand key ─────────────────────────────────────────────────────────────────────────────────────────

/** Before NFKC: the invisible characters and the marks removed, the blank ones read as spaces. */
const BEFORE_NFKC = new Map();
for (const [first, last] of INVISIBLE_CODE_POINTS) {
  for (let cp = first; cp <= last; cp += 1) BEFORE_NFKC.set(cp, '');
}
for (const cp of BLANK_CODE_POINTS) BEFORE_NFKC.set(cp, ' ');
for (const mark of PRE_NFKC_MARKS) BEFORE_NFKC.set(mark.codePointAt(0), '');

function beforeNfkc(raw) {
  let out = '';
  for (const ch of raw) {
    const to = BEFORE_NFKC.get(ch.codePointAt(0));
    out += to === undefined ? ch : to;
  }
  return out;
}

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

/** brand_key._without_tail: where taking the tail would leave nothing, nothing is taken. */
function withoutTail(key) {
  const reversed = Array.from(key).reverse().join('');
  const taken = TAIL_RE.exec(reversed)[0].length; // ASCII only, so UTF-16 units are code points
  const kept = key.slice(0, key.length - taken);
  return kept || key;
}

function brandKeyStep(raw) {
  if (typeof raw !== 'string') return null;
  const text = beforeNfkc(raw).normalize('NFKC');
  // Runs of spaces first: the normaliser's own pattern is quadratic in them.
  const key = withoutTail(catalogNormalizeBrand(pythonSplit(text).join(' '))).normalize('NFKC');
  return key || null;
}

/**
 * The brand key of `raw`, or null: when nothing is left, and when `raw` holds a version-dependent code point
 * (versionDependent tells the two apart; the second is not "no brand").
 */
function sellerBrandKey(raw) {
  if (versionDependent(raw)) return null;
  const key = brandKeyStep(raw);
  if (key === null || brandKeyStep(key) !== key) return null;
  return key;
}

// ── the seller key ────────────────────────────────────────────────────────────────────────────────────────

/** domain.MAX_EXTRACTED_HOST_CHARS and MAX_HOST_CHARS, in code points (Python's len). */
const MAX_EXTRACTED_HOST_CHARS = 1024;
const MAX_HOST_CHARS = 253;

/** domain.C0 and domain._TRIM: Python's whitespace and the other ASCII control characters. */
const C0 = String.fromCodePoint(...[...Array(8).keys()].map((i) => i + 1), ...[...Array(14).keys()].map((i) => i + 14));
const TRIM = String.fromCodePoint(
  ...[9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 0x85, 0xA0, 0x1680],
  ...[...Array(11).keys()].map((i) => 0x2000 + i),
  0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
) + C0;

function stripTrim(text) {
  let start = 0;
  let end = text.length;
  while (start < end && TRIM.includes(text[start])) start += 1;
  while (end > start && TRIM.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/;
const HOST_END_RE = /[/?#]/;
const PUNYCODE_RE = /(?:^|[^a-z0-9-])xn--/;
const PLAIN_RE = /^[a-z0-9_.-]*$/;
const NUMERIC_LABEL_RE = /^(?:0x[0-9a-f]*|[0-9]+)$/;

/** Python `len` with an early stop: true when `text` holds more than `limit` code points. */
function longerThan(text, limit) {
  if (text.length <= limit) return false; // fewer UTF-16 units than the limit: fewer code points too
  let n = 0;
  for (const _ of text) { // eslint-disable-line no-unused-vars
    n += 1;
    if (n > limit) return true;
  }
  return false;
}

/** The text up to the first "/", "?" or "#". */
function cutAtHostEnd(text) {
  const m = HOST_END_RE.exec(text);
  return m ? text.slice(0, m.index) : text;
}

/** domain.seller_host: the host the key is taken from, or null. Not new URL() and not urllib. */
function sellerHost(value) {
  if (typeof value !== 'string') return null;
  let v = stripTrim(rstripChars(stripTrim(value), '.')).toLowerCase().split('\\').join('/');
  if (v.includes('://')) {
    v = v.replace(/[\t\n\r]/g, '');
    const scheme = URL_SCHEME_RE.exec(v);
    const rest = scheme ? v.slice(scheme[0].length) : v;
    v = rest.startsWith('//') ? cutAtHostEnd(rest.slice(2)) : '';
    if (v.includes('[') || v.includes(']')) return null;
  } else {
    v = cutAtHostEnd(v.startsWith('//') ? v.slice(2) : v);
  }
  if (longerThan(v, MAX_EXTRACTED_HOST_CHARS)) return null;
  const atParts = v.split('@');
  v = rstripChars(atParts[atParts.length - 1].split(':')[0], '.');
  const host = v.startsWith('www.') ? v.slice(4) : v;
  if (longerThan(host, MAX_HOST_CHARS)) return null;
  return host || null;
}

/** seller_identity._plausible_registrable. */
function plausibleRegistrable(registrable) {
  if (!registrable || !registrable.includes('.')) return false;
  return !GENERIC_LABEL_SET.has(registrable.slice(0, registrable.indexOf('.')));
}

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
  // A wrong key stops a row from falling to its next address and its merchant id; no key does not.
  if (!PLAIN_RE.test(registrable)) return null;
  if (registrable.startsWith('.')) return null; // an empty first label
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
  // The same host the key is taken from; where there is none, the text itself.
  let host = sellerHost(value) || '';
  if (!host.includes('.')) host = stripTrim(value).toLowerCase();
  return /[^\u0000-\u007f]/u.test(host) || PUNYCODE_RE.test(host);
}

module.exports = {
  PUBLIC_SUFFIXES,
  SHARED_HOSTS,
  SELLER_SUFFIXES,
  GENERIC_SECOND_LEVEL_LABELS,
  BRAND_SUFFIX_TOKENS,
  PRE_NFKC_MARKS,
  WILDCARD_BRAND,
  INVISIBLE_CODE_POINTS,
  BLANK_CODE_POINTS,
  TAIL_REVERSED,
  MAX_EXTRACTED_HOST_CHARS,
  MAX_HOST_CHARS,
  VERSION_DEPENDENT_UNICODE: VERSION_DEPENDENT.unicode_version,
  sellerBrandKey,
  sellerRegistrableDomain,
  isInternationalDomain,
  versionDependent,
  // The steps, exported for the pin tests only.
  _internals: Object.freeze({ catalogNormalizeBrand, withoutTail, sellerHost, C0, TRIM }),
};
