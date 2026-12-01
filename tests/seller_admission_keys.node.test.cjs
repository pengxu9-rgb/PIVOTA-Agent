'use strict';

// ADR-033 phase 1, P2: the gateway twin of the backend's seller-admission keys, pinned to the backend's case file.
//
// tests/fixtures/seller_admission_key_cases_v1.json is a byte-for-byte copy of the backend's file of the same
// name. The backend runs it through its Python functions (tests/test_seller_admission_keys.py) and through its
// database copies (migration 303); this file runs it through src/services/sellerAdmission/keys.js. Both repos pin
// the same sha256, so a change on one side that is not mirrored on the other fails here or there. The suffix sets,
// the generic labels and the brand suffix tokens are pinned by the backend's own digests, computed the backend's
// way: sha256 of the sorted members joined by "\n".

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const keys = require('../src/services/sellerAdmission/keys');
const contentKey = require('../src/services/contentKey');
const offerSellerIdentity = require('../src/services/offerSellerIdentity');

const { sellerBrandKey, sellerRegistrableDomain, isInternationalDomain } = keys;

const CASES_PATH = path.join(__dirname, 'fixtures', 'seller_admission_key_cases_v1.json');
const CASES = JSON.parse(fs.readFileSync(CASES_PATH, 'utf8'));

// The backend's tests/test_seller_admission_keys.py holds the same five digests.
const CASES_SHA256 = 'a15f5c821965b4b8021df4b96515754399f3e07b355e0d6fa124abe3f9d2dcfc';
const PUBLIC_SUFFIXES_SHA256 = 'c42763ae99fe0d5729324654b9fbce4a17bf3ff0a3877644513f23da2649ef4d';
const SHARED_HOSTS_SHA256 = '73618533add1935d92ab76287090d905da81a17fac0009bef4dc2ceba02cd916';
const GENERIC_SECOND_LEVEL_LABELS_SHA256 = 'e93422572646acd5b31a34d11dcc2651073cee821990d7bbfa95110d52afc623';
const BRAND_SUFFIX_TOKENS_SHA256 = '1fb952bd3aeaaecbb263512e1f02dd99e5822d5ebc69165e1e24577c83f914f0';

// The backend's REQUIRED_BRAND_CASES and REQUIRED_DOMAIN_CASES. A case may be added; none of these may go.
const REQUIRED_BRAND_CASES = [
  'latin_plain', 'registered_sign', 'trade_mark_sign', 'parenthesised_r', 'parenthesised_tm_mid',
  'suffix_inc', 'suffix_chain', 'suffix_alone_is_empty', 'marks_alone_are_empty', 'empty', 'whitespace_alone',
  'not_a_string', 'fullwidth_letters_and_parenthesised_r', 'accent_kept', 'accent_decomposed_composes',
  'german_sharp_s', 'german_capital_sharp_s', 'turkish_dotted_capital_i', 'turkish_dotless_small_i',
  'greek_final_sigma', 'greek_sigma_starting_a_word', 'greek_final_sigma_two_words', 'korean',
  'japanese_halfwidth_katakana', 'chinese', 'cyrillic_with_suffix',
];
const REQUIRED_DOMAIN_CASES = [
  'bare', 'upper_case', 'trailing_dot', 'www', 'subdomain', 'https_url_with_path_query_fragment',
  'url_with_userinfo_and_port', 'host_with_port', 'host_with_path', 'not_a_scheme', 'bracketed_host',
  'platform_tenant', 'platform_tenant_subdomain', 'curated_country_suffix', 'curated_country_suffix_alone',
  'uncurated_country_domain', 'uncurated_country_domain_deeper', 'bare_tld', 'empty', 'not_a_string',
  'international_unicode', 'international_upper_case', 'international_punycode',
  'platform_suffix_alone', 'platform_suffix_alone_www_url', 'uncurated_suffix_alone', 'ipv4',
  'ipv4_url_with_port_and_path', 'numeric_last_label', 'ipv6_bracketed_alone', 'ipv6_bracketed_url_with_port',
  'ipv6_bare',
  'shared_host_country_suffix', 'shared_platform_tenant', 'shared_platform_tenant_subdomain_url',
  'shared_platform_alone', 'shared_platform_alone_www_url', 'dot_slash_junk', 'userinfo_then_whitespace_junk',
  'www_registrable_is_not_its_own_key',
];

/** Python's sorted() over str: by code point (JS's default sort is by UTF-16 unit). */
function byCodePoint(a, b) {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
}

/** The backend's _digest: sha256 of the sorted members joined by "\n", as UTF-8. */
function digest(members) {
  return crypto.createHash('sha256').update([...new Set(members)].sort(byCodePoint).join('\n'), 'utf8').digest('hex');
}

const rstripDotComma = (t) => t.replace(/[.,]+$/, '');

// ── the pins ──────────────────────────────────────────────────────────────────────────────────────────────

test('the case file is byte for byte the backend\'s', () => {
  const actual = crypto.createHash('sha256').update(fs.readFileSync(CASES_PATH)).digest('hex');
  assert.equal(actual, CASES_SHA256,
    'seller_admission_key_cases_v1.json changed. Copy the backend\'s file again, update CASES_SHA256 here AND in '
    + 'the backend\'s tests/test_seller_admission_keys.py, and land both together.');
});

test('the case file holds every required case, once', () => {
  assert.equal(CASES.version, 1);
  const brandNames = CASES.brand_keys.map((c) => c.name);
  const domainNames = CASES.domains.map((c) => c.name);
  assert.equal(new Set(brandNames).size, brandNames.length, 'duplicate brand case names');
  assert.equal(new Set(domainNames).size, domainNames.length, 'duplicate domain case names');
  assert.deepEqual(REQUIRED_BRAND_CASES.filter((n) => !brandNames.includes(n)), []);
  assert.deepEqual(REQUIRED_DOMAIN_CASES.filter((n) => !domainNames.includes(n)), []);
});

test('the public-suffix set is the backend\'s', () => {
  assert.equal(digest(keys.PUBLIC_SUFFIXES), PUBLIC_SUFFIXES_SHA256);
  assert.equal(new Set(keys.PUBLIC_SUFFIXES).size, keys.PUBLIC_SUFFIXES.length);
});

test('the shared-host set is the backend\'s', () => {
  assert.equal(digest(keys.SHARED_HOSTS), SHARED_HOSTS_SHA256);
  assert.equal(new Set(keys.SHARED_HOSTS).size, keys.SHARED_HOSTS.length);
});

test('the seller suffixes are the two sets together, each of two labels', () => {
  assert.deepEqual([...keys.SELLER_SUFFIXES].sort(), [...new Set([...keys.PUBLIC_SUFFIXES, ...keys.SHARED_HOSTS])].sort());
  for (const suffix of keys.SELLER_SUFFIXES) assert.equal(suffix.split('.').length, 2, suffix);
});

test('the generic second-level labels are the backend\'s', () => {
  assert.equal(digest(keys.GENERIC_SECOND_LEVEL_LABELS), GENERIC_SECOND_LEVEL_LABELS_SHA256);
});

test('the brand suffix tokens are the backend\'s (compared with ".," stripped, as the backend pins them)', () => {
  assert.equal(digest(keys.BRAND_SUFFIX_TOKENS.map(rstripDotComma)), BRAND_SUFFIX_TOKENS_SHA256);
});

test('the exported constants are frozen', () => {
  for (const name of [
    'PUBLIC_SUFFIXES', 'SHARED_HOSTS', 'SELLER_SUFFIXES', 'GENERIC_SECOND_LEVEL_LABELS', 'BRAND_SUFFIX_TOKENS',
    'PRE_NFKC_MARKS',
  ]) {
    assert.ok(Object.isFrozen(keys[name]), name);
  }
  assert.deepEqual([...keys.PRE_NFKC_MARKS], ['™']);
  assert.equal(keys.WILDCARD_BRAND, '*');
});

// ── every shared case ─────────────────────────────────────────────────────────────────────────────────────

for (const c of CASES.brand_keys) {
  test(`brand key: ${c.name}`, () => {
    assert.equal(sellerBrandKey(c.raw), c.key);
    if (c.key !== null) assert.equal(sellerBrandKey(c.key), c.key, 'a key must be its own key');
  });
}

for (const c of CASES.domains) {
  test(`domain: ${c.name}`, () => {
    assert.equal(sellerRegistrableDomain(c.raw), c.registrable);
    assert.equal(isInternationalDomain(c.raw), c.international);
    if (c.registrable !== null) assert.equal(sellerRegistrableDomain(c.registrable), c.registrable, 'its own key');
  });
}

test('every brand case: the token walk agrees with contentKey.normalizeBrand (the same Python function)', () => {
  const { catalogNormalizeBrand } = keys._internals;
  for (const c of CASES.brand_keys) {
    if (typeof c.raw !== 'string') continue;
    const text = c.raw.normalize('NFKC');
    assert.equal(catalogNormalizeBrand(text), contentKey.normalizeBrand(text), c.name);
  }
});

test('no seller suffix is a registrable domain; a registration under each is its own key', () => {
  for (const suffix of keys.SELLER_SUFFIXES) {
    for (const raw of [suffix, `www.${suffix}`, `https://${suffix}/`]) {
      assert.equal(sellerRegistrableDomain(raw), null, raw);
    }
    assert.equal(sellerRegistrableDomain(`examplestore.${suffix}`), `examplestore.${suffix}`);
  }
});

test('lower case, not case folding (Amendment 3 item 7)', () => {
  assert.equal(sellerBrandKey('Alpha Straße'), 'alpha straße');
  assert.equal(sellerBrandKey('ΑΛΦΑΣ'), 'αλφας');
});

test('a non-Latin brand keeps a key; the seller-type normaliser would empty it', () => {
  const korean = CASES.brand_keys.find((c) => c.name === 'korean');
  assert.equal(sellerBrandKey(korean.raw), korean.key);
  assert.equal(offerSellerIdentity.normalizeBrand(korean.raw), '');
});

// ── gateway-only cases (not in the shared file) ───────────────────────────────────────────────────────────

test('a punycode host keys in punycode, at any depth and through a URL with a port', () => {
  for (const raw of [
    'xn--bcher-alpha-9ya.example',
    'https://www.shop.xn--bcher-alpha-9ya.example:8443/products/alpha?x=1',
    'XN--BCHER-ALPHA-9YA.EXAMPLE.',
  ]) {
    assert.equal(sellerRegistrableDomain(raw), 'xn--bcher-alpha-9ya.example', raw);
    assert.equal(isInternationalDomain(raw), true, raw);
  }
});

test('a Unicode host in a URL keeps Unicode: new URL() would have turned it into punycode', () => {
  const raw = 'https://shop.bücher-alpha.example:8443/products/alpha';
  assert.equal(sellerRegistrableDomain(raw), 'bücher-alpha.example');
  assert.equal(isInternationalDomain(raw), true);
  // The reason this module parses the host itself: WHATWG URL parsing rewrites the host, and the rewritten host
  // is another key. (The shared file's "xn--bcher-alpha-9ya" is an invented label, not this name's encoding.)
  const viaUrl = new URL(raw).hostname;
  assert.equal(viaUrl, 'shop.xn--bcher-alpha-thb.example');
  assert.equal(sellerRegistrableDomain(viaUrl), 'xn--bcher-alpha-thb.example');
});

test('a URL as new URL() serialises it, with a port, keys like the raw text', () => {
  const href = new URL('https://User@Shop.ExampleStore.test:8443/products/alpha?x=1#top').href;
  assert.equal(sellerRegistrableDomain(href), 'examplestore.test');
  assert.equal(sellerRegistrableDomain(new URL('http://examplestore.test:8080').host), 'examplestore.test');
  assert.equal(sellerRegistrableDomain('https://brand-alpha.myshopify.com:443/'), 'brand-alpha.myshopify.com');
  assert.equal(isInternationalDomain(href), false);
});

test('Python whitespace, not JS whitespace', () => {
  // U+0085 is Python whitespace (str.split splits on it); U+FEFF is JS whitespace only.
  assert.equal(sellerBrandKey('Brand\u0085Alpha Inc'), 'brand alpha');
  assert.equal(sellerBrandKey('﻿Brand Alpha'), '﻿brand alpha');
  assert.equal(sellerRegistrableDomain('\u0085examplestore.test\u0085'), 'examplestore.test');
});

test('root-locale lower case: a capital I is "i", never the Turkish dotless "ı"', () => {
  assert.equal(sellerBrandKey('BRAND ILIA'), 'brand ilia');
  assert.equal(sellerRegistrableDomain('SHOP.ILIA-STORE.TEST'), 'ilia-store.test');
});

test('urlsplit\'s refusals give no key, and is_international_domain then reads the raw text', () => {
  // An unbalanced bracket, and a bracketed IPv4: Python's urlsplit raises ValueError.
  assert.equal(sellerRegistrableDomain('https://[examplestore.test/'), null);
  assert.equal(sellerRegistrableDomain('https://[192.0.2.10]/'), null);
  assert.equal(isInternationalDomain('https://[::g]/bücher'), true);
  assert.equal(isInternationalDomain('https://[::1]/bücher'), false);
  // A netloc whose NFKC grows a "/" (U+FF0F, fullwidth solidus) is refused the same way.
  assert.equal(sellerRegistrableDomain('https://examplestore.test／x/'), null);
});

test('not a string gives no key', () => {
  for (const raw of [undefined, 42, {}, ['examplestore.test'], new String('examplestore.test')]) {
    assert.equal(sellerBrandKey(raw), null);
    assert.equal(sellerRegistrableDomain(raw), null);
    assert.equal(isInternationalDomain(raw), false);
  }
});
