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

// The backend's tests/test_seller_admission_keys.py holds the same digests.
const CASES_SHA256 = '2165914ccadb231dccc30494ca963d5bc3b18fc741b28665cd8346b78a7e26fa';
// The version-dependent code points (src/services/sellerAdmission/version_dependent_code_points_v1.json).
const VERSION_DEPENDENT_SHA256 = '34655e94079bce664f963dc9ba52b6f11039c1e4d3e5daa626cd8b9bc3e74797';
const PUBLIC_SUFFIXES_SHA256 = 'c42763ae99fe0d5729324654b9fbce4a17bf3ff0a3877644513f23da2649ef4d';
const SHARED_HOSTS_SHA256 = '73618533add1935d92ab76287090d905da81a17fac0009bef4dc2ceba02cd916';
const GENERIC_SECOND_LEVEL_LABELS_SHA256 = 'e93422572646acd5b31a34d11dcc2651073cee821990d7bbfa95110d52afc623';
const BRAND_SUFFIX_TOKENS_SHA256 = '1fb952bd3aeaaecbb263512e1f02dd99e5822d5ebc69165e1e24577c83f914f0';

// The backend's REQUIRED_BRAND_CASES and REQUIRED_DOMAIN_CASES. A case may be added; none of these may go.
// The backend's REQUIRED_BRAND_CASES and REQUIRED_DOMAIN_CASES, sorted. A case may be added; none of these may go.
const REQUIRED_BRAND_CASES = [
  'a_thousand_turns', 'accent_decomposed_composes', 'accent_kept', 'asterisk_with_suffix_keys_to_the_wildcard',
  'between_tags_and_selectors_removed', 'blank_before_a_suffix', 'blank_braille_at_end', 'blank_braille_both_ends',
  'blank_braille_first', 'blank_braille_inside', 'blanks_only', 'byte_order_mark', 'c1_control_character',
  'chinese', 'co_comma_inc', 'combining_grapheme_joiner', 'comma_co_dot_comma_ltd', 'comma_inc',
  'comma_inc_comma_ltd', 'comma_no_space_chain', 'comma_no_space_inc', 'comma_then_suffix_alone',
  'commas_and_invisible_only', 'control_character', 'control_characters_only', 'cyrillic_with_suffix',
  'direction_marks', 'dots_between', 'dotted_suffix_kept', 'empty', 'fifty_turns',
  'fullwidth_asterisk_keys_to_the_wildcard', 'fullwidth_letters_and_parenthesised_r', 'german_capital_sharp_s',
  'german_sharp_s', 'greek_dialytika_tonos_recomposes', 'greek_final_sigma', 'greek_final_sigma_two_words',
  'greek_sigma_before_punctuation_and_a_letter', 'greek_sigma_starting_a_word', 'greek_small_sigma_kept',
  'halfwidth_filler_both_ends', 'halfwidth_filler_first', 'halfwidth_filler_inside', 'hangul_filler',
  'hangul_filler_between_jamo', 'hangul_filler_both_ends', 'hangul_filler_first', 'ideographic_space',
  'inc_space_comma', 'inner_comma_kept', 'inner_comma_kept_with_suffix', 'inner_comma_no_space_kept',
  'invisible_and_spaces_only', 'invisible_and_suffixes_only', 'invisible_inside_the_suffix', 'invisible_only',
  'invisible_then_suffix', 'japanese_halfwidth_katakana', 'korean', 'latin_plain', 'latin_upper', 'ligature',
  'long_s', 'many_inner_spaces', 'marks_alone_are_empty', 'musical_format_control_at_end',
  'musical_format_control_inside', 'newline_is_a_space', 'next_line_is_a_space', 'no_break_space', 'not_a_string',
  'object_replacement_at_end', 'object_replacement_inside', 'only_commas', 'only_dots', 'only_punctuation',
  'parenthesised_r', 'parenthesised_tm_mid', 'registered_sign', 'registered_sign_after_a_capital_sigma',
  'registered_sign_before_a_capital_sigma', 'registered_sign_before_a_combining_mark',
  'registered_sign_between_spaces', 'replacement_character_kept', 'reserved_ignorable_e01f0_at_end',
  'reserved_ignorable_e01f0_inside', 'reserved_ignorable_e0fff_at_end', 'reserved_ignorable_e0fff_inside',
  'reserved_ignorable_fff0_at_end', 'reserved_ignorable_fff0_inside', 'reserved_ignorable_fff8_at_end',
  'reserved_ignorable_fff8_inside', 'shorthand_format_control_at_end', 'shorthand_format_control_inside',
  'soft_hyphen', 'space_comma_inc', 'space_comma_space_inc', 'suffix_alone_is_empty', 'suffix_chain',
  'suffix_company_llc_corp', 'suffix_inc', 'suffix_letters_inside_a_word_kept', 'suffix_only_at_the_end',
  'suffix_then_comma_alone', 'suffix_word_inside_kept', 'suffixes_only', 'suffixes_only_with_commas',
  'tab_is_a_space', 'tag_at_end', 'tag_first', 'tag_inside', 'tags_only', 'ten_turns', 'trade_mark_sign',
  'trade_mark_sign_mid_word', 'trailing_commas', 'turkish_dotless_small_i', 'turkish_dotted_capital_i',
  'variation_selector', 'variation_supplement_at_end', 'variation_supplement_inside',
  'visible_punctuation_beside_a_suffix_kept', 'whitespace_alone', 'whitespace_runs_and_edges', 'word_joiner',
  'zero_width_joiner', 'zero_width_non_joiner', 'zero_width_space_inside',
];
const REQUIRED_DOMAIN_CASES = [
  'alphanumeric_last_label_kept', 'angle_brackets', 'backslash_authority', 'backslash_path',
  'backslash_path_no_scheme', 'backslash_protocol_relative', 'backslash_then_userinfo', 'bare', 'bare_tld',
  'bracket_in_protocol_relative_subdomain', 'bracket_in_subdomain_no_scheme', 'bracket_in_url_subdomain',
  'bracketed_host', 'byte_order_mark', 'circled_letter', 'closing_bracket_in_url_subdomain', 'comma_list',
  'control_character_inside', 'curated_country_suffix', 'curated_country_suffix_alone', 'delete_not_trimmed',
  'dot_before_path', 'dot_before_port', 'dot_slash_junk', 'dotless_small_i', 'dots_before_port', 'dotted_capital_i',
  'double_backslash_start', 'empty', 'empty_label', 'empty_label_after_www', 'empty_label_before_a_country_suffix',
  'empty_label_left_of_the_key', 'empty_label_other', 'escape_trimmed', 'fragment_no_scheme', 'fullwidth_dot',
  'fullwidth_letter', 'hair_space_trimmed', 'hex_ipv4', 'hex_ipv4_empty', 'hex_ipv4_other', 'hex_ipv4_short',
  'hex_ipv4_upper', 'hex_like_label_kept', 'host_with_path', 'host_with_port', 'https_url_with_path_query_fragment',
  'ideographic_full_stop', 'ideographic_space_trimmed', 'international_backslash_scheme',
  'international_backslashes', 'international_dot_before_port', 'international_leading_control',
  'international_no_host', 'international_protocol_relative', 'international_protocol_relative_subdomain',
  'international_punycode', 'international_query', 'international_tab_inside', 'international_unicode',
  'international_upper_case', 'ipv4', 'ipv4_url_with_port_and_path', 'ipv6_bare', 'ipv6_bracketed_alone',
  'ipv6_bracketed_url_with_port', 'kelvin_sign_lowers_to_k', 'last_at_sign_decides', 'leading_control_character',
  'leading_dot', 'line_break_inside_a_url', 'long_s', 'next_line_trimmed', 'no_scheme_before_the_slashes',
  'no_slash_scheme', 'non_ascii_subdomain_only', 'not_a_scheme', 'not_a_string', 'not_hex_last_label',
  'not_international_in_the_query', 'not_international_inside_a_label', 'numeric_last_label', 'octal_ipv4',
  'one_slash', 'one_slash_scheme', 'only_a_suffix_and_a_dot', 'percent_encoded', 'platform_suffix_alone',
  'platform_suffix_alone_www_url', 'platform_tenant', 'platform_tenant_subdomain', 'protocol_relative',
  'protocol_relative_cut_at_fragment', 'protocol_relative_cut_at_query', 'query_no_scheme', 'query_then_userinfo',
  'quoted', 'scheme_starting_with_a_digit', 'scheme_starting_with_a_digit_then_userinfo',
  'scheme_with_a_question_mark_then_userinfo', 'scheme_with_a_space', 'scheme_with_digits_plus_dot_dash',
  'scheme_without_slashes', 'second_trim_takes_control_characters', 'second_trim_takes_whitespace', 'semicolon',
  'shared_host_country_suffix', 'shared_platform_alone', 'shared_platform_alone_www_url', 'shared_platform_tenant',
  'shared_platform_tenant_subdomain_url', 'slash_lookalike_in_subdomain', 'slash_then_userinfo',
  'soft_hyphen_in_host', 'space_before_path', 'space_in_host', 'subdomain', 'surrounding_space',
  'tab_inside_a_host', 'tab_inside_a_url', 'three_slashes', 'tilde_in_host', 'trailing_dot',
  'uncurated_country_domain', 'uncurated_country_domain_deeper', 'uncurated_suffix_alone', 'underscore_kept',
  'upper_case', 'upper_case_url', 'url_in_query_no_scheme', 'url_query_without_path', 'url_with_userinfo_and_port',
  'userinfo_then_whitespace_junk', 'www', 'www_registrable_is_not_its_own_key', 'zero_width_in_host',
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
    'PRE_NFKC_MARKS', 'INVISIBLE_CODE_POINTS', 'BLANK_CODE_POINTS',
  ]) {
    assert.ok(Object.isFrozen(keys[name]), name);
  }
  assert.deepEqual([...keys.PRE_NFKC_MARKS], ['™', '®']);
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

test('a Unicode host has no key; new URL() would have turned it into a punycode one', () => {
  const raw = 'https://shop.bücher-alpha.example:8443/products/alpha';
  assert.equal(sellerRegistrableDomain(raw), null);
  assert.equal(isInternationalDomain(raw), true);
  // WHATWG URL parsing rewrites the host, and the rewritten host is a key: never key a parsed URL's host.
  const viaUrl = new URL(raw).hostname;
  assert.equal(viaUrl, 'shop.xn--bcher-alpha-thb.example');
  assert.equal(sellerRegistrableDomain(viaUrl), 'xn--bcher-alpha-thb.example');
  assert.equal(isInternationalDomain(viaUrl), true);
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
  assert.equal(sellerBrandKey('\ufeffBrand Alpha'), 'brand alpha', 'U+FEFF is removed with the invisible ones');
  assert.equal(sellerRegistrableDomain('\u0085examplestore.test\u0085'), 'examplestore.test');
});

test('root-locale lower case: a capital I is "i", never the Turkish dotless "ı"', () => {
  assert.equal(sellerBrandKey('BRAND ILIA'), 'brand ilia');
  assert.equal(sellerRegistrableDomain('SHOP.ILIA-STORE.TEST'), 'ilia-store.test');
});

test('a bracket in a URL host, or a host the cut leaves odd, gives no key', () => {
  assert.equal(sellerRegistrableDomain('https://[examplestore.test/'), null);
  assert.equal(sellerRegistrableDomain('https://[192.0.2.10]/'), null);
  assert.equal(sellerRegistrableDomain('https://examplestore.test\uff0fx/'), null);
  // No host: the international check reads the text itself.
  assert.equal(isInternationalDomain('https://[::1]/bücher'), true);
  assert.equal(isInternationalDomain('https://[::1]/books'), false);
});

test('not a string gives no key', () => {
  for (const raw of [undefined, 42, {}, ['examplestore.test'], new String('examplestore.test')]) {
    assert.equal(sellerBrandKey(raw), null);
    assert.equal(sellerRegistrableDomain(raw), null);
    assert.equal(isInternationalDomain(raw), false);
  }
});

// ── the backend's later rules (303 at a994e1d74) ─────────────────────────────────────────────────────────────

test('the invisible and the blank code points are the case file\'s lists', () => {
  const hex = (n) => n.toString(16).toUpperCase().padStart(4, '0');
  assert.deepEqual(keys.INVISIBLE_CODE_POINTS.map(([a, b]) => [hex(a), hex(b)]), CASES.invisible_code_points);
  assert.deepEqual(keys.BLANK_CODE_POINTS.map(hex), CASES.blank_code_points);
  for (const cp of keys.BLANK_CODE_POINTS) {
    const ch = String.fromCodePoint(cp);
    assert.equal(sellerBrandKey(`${ch}Brand${ch}Alpha${ch}`), 'brand alpha', hex(cp));
    assert.equal(sellerBrandKey(`Bra${ch}nd`), 'bra nd', hex(cp));
  }
  for (const [first, last] of keys.INVISIBLE_CODE_POINTS) {
    for (const cp of new Set([first, last, (first + last) >> 1])) {
      const ch = String.fromCodePoint(cp);
      assert.equal(sellerBrandKey(`Bra${ch}nd Alpha${ch}`), 'brand alpha', hex(cp));
    }
  }
});

test('the tail pattern is the backend\'s, and takes commas and company words off one at a time', () => {
  assert.equal(keys.TAIL_REVERSED, '^[ ,]*([.,]*(cni|cll|dtl|proc|oc|ynapmoc)[ ,]+)*');
  const { withoutTail } = keys._internals;
  for (const [text, want] of [
    ['brand alpha, inc', 'brand alpha'], ['brand alpha,inc,ltd', 'brand alpha'], ['brand alpha,', 'brand alpha'],
    ['incase', 'incase'], ['alpha co beta', 'alpha co beta'], [',,,', ',,,'], ['co,inc', 'co'],
    ['brand ΑΛΦΑ, co.,', 'brand ΑΛΦΑ'],
  ]) {
    assert.equal(withoutTail(text), want, text);
  }
});

test('® and ™ are removed first: beside a capital sigma they change nothing', () => {
  assert.equal(sellerBrandKey('ΑΣ®Β'), 'ασβ');
  assert.equal(sellerBrandKey('Α®Σ'), 'ας');
  assert.equal(sellerBrandKey('Brand ® ® Alpha'), 'brand alpha');
});

test('the length guards count code points, as Python\'s len does', () => {
  assert.equal(keys.MAX_EXTRACTED_HOST_CHARS, 1024);
  assert.equal(keys.MAX_HOST_CHARS, 253);
  const host253 = `${'x'.repeat(249)}.com`;
  assert.equal(sellerRegistrableDomain(host253), host253);
  assert.equal(sellerRegistrableDomain(`${'x'.repeat(250)}.com`), null);
  const { sellerHost } = keys._internals;
  // 600 astral code points are 1,200 UTF-16 units: under the 1,024 code-point cut, so the next steps read them.
  assert.equal(sellerHost(`https://${'\u{1F600}'.repeat(600)}@examplestore.test/`), 'examplestore.test');
  assert.equal(sellerHost(`https://${'\u{1F600}'.repeat(1025)}@examplestore.test/`), null);
  const start = process.hrtime.bigint();
  for (const size of [64_000, 500_000]) {
    assert.equal(sellerRegistrableDomain(`${'a'.repeat(size)}.com`), null);
    sellerBrandKey(`a${' '.repeat(size)}b`);
    sellerBrandKey(`Brand Alpha${','.repeat(size)}`);
  }
  assert.ok(Number(process.hrtime.bigint() - start) / 1e9 < 10);
});

// ── the version-dependent code points ─────────────────────────────────────────────────────────────────────

const VD_PATH = path.join(__dirname, '..', 'src', 'services', 'sellerAdmission', 'version_dependent_code_points_v1.json');

test('the version-dependent list is the generated one, pinned by the backend\'s digest', () => {
  const actual = crypto.createHash('sha256').update(fs.readFileSync(VD_PATH)).digest('hex');
  assert.equal(actual, VERSION_DEPENDENT_SHA256,
    'version_dependent_code_points_v1.json changed. It is generated by the backend; copy it again and update both digests.');
  const doc = JSON.parse(fs.readFileSync(VD_PATH, 'utf8'));
  assert.equal(doc.unicode_version, '14.0');
  assert.equal(keys.VERSION_DEPENDENT_UNICODE, '14.0');
  let count = 0;
  let last = -1;
  for (const [a, b] of doc.ranges) {
    const lo = Number.parseInt(a, 16);
    const hi = Number.parseInt(b, 16);
    assert.ok(lo > last + 1 && hi >= lo, `${a}-${b}`);
    count += hi - lo + 1;
    last = hi;
  }
  assert.equal(count, doc.count);
});

test('the loaded lookup is the file, for every code point', () => {
  const doc = JSON.parse(fs.readFileSync(VD_PATH, 'utf8'));
  const wanted = new Uint8Array(0x110000);
  for (const [a, b] of doc.ranges) wanted.fill(1, Number.parseInt(a, 16), Number.parseInt(b, 16) + 1);
  const wrong = [];
  for (let cp = 0; cp < 0x110000; cp += 1) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue; // a lone surrogate is not a code point a string can hold alone
    if (keys.versionDependent(String.fromCodePoint(cp)) !== (wanted[cp] === 1)) wrong.push(cp.toString(16));
    if (wrong.length > 10) break;
  }
  assert.deepEqual(wrong, []);
  // The last range, whose loss a hash of the file would not notice.
  const last = Number.parseInt(doc.ranges[doc.ranges.length - 1][1], 16);
  assert.equal(sellerBrandKey(`Brand${String.fromCodePoint(last)}`), null);
});

test('a brand holding a version-dependent code point gets no key, and is told apart from no brand', () => {
  for (const cp of [0x1E030, 0x1CCD6, 0x10D50, 0xA7CB, 0x1171E, 0x0295, 0x31350, 0x2EBF0]) {
    const raw = `Brand${String.fromCodePoint(cp)}Alpha`;
    assert.equal(keys.versionDependent(raw), true, cp.toString(16));
    assert.equal(sellerBrandKey(raw), null, cp.toString(16));
  }
  // Not version-dependent: assigned in 14.0, the invisible ones (removed first), a noncharacter, private use.
  for (const cp of [0x41, 0x3A3, 0xAC00, 0xE0001, 0xE01F0, 0xFDD0, 0xFFFE, 0xE000, 0xF0000]) {
    assert.equal(keys.versionDependent(`Brand${String.fromCodePoint(cp)}`), false, cp.toString(16));
  }
  assert.equal(keys.versionDependent(''), false);
  assert.equal(sellerBrandKey(''), null);
  assert.equal(keys.versionDependent(42), false);
  // Read on the raw text: what NFKC would do first does not matter.
  assert.equal(keys.versionDependent('\u{1CCD6}RAND'), true);
});

test('no shared case is version-dependent', () => {
  for (const c of CASES.brand_keys) assert.equal(keys.versionDependent(c.raw), false, c.name);
});

test('TRIPWIRE: the Unicode and ICU of this Node, against the versions the list was checked with', () => {
  // Only versions a check has run on: 14.0 (the rule's own), 15.0 and 16.0 (the backend's generator, with Python's
  // tables) and 17.0 (with ICU 78's tables, by a one-off Node run, not by the generator: each code point's NFKC and
  // lower case alone and its effect on a capital sigma beside 'a', nothing outside the set). A newer Node or a new ICU
  // in a 20.x release fails here: check that version the same way, then add it.
  const { unicode, icu } = process.versions;
  console.log(`node ${process.version} unicode ${unicode} icu ${icu}`); // eslint-disable-line no-console
  assert.ok(['14.0', '15.0', '16.0', '17.0'].includes(unicode), `Unicode ${unicode}: not checked`);
  assert.ok(icu, 'Node without ICU: String.prototype.normalize is not reliable');
});

// ── the backend's Python over a random corpus ─────────────────────────────────────────────────────────────

test('the backend\'s answers over a random corpus (tests/fixtures/seller_admission_key_corpus_v1.json)', () => {
  const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'seller_admission_key_corpus_v1.json'), 'utf8'));
  assert.ok(corpus.brands.length >= 3000 && corpus.domains.length >= 3000);
  const wrong = [];
  let versionDependent = 0;
  for (const [raw, key, vd] of corpus.brands) {
    // The backend's answers, both of them: its key (null for a version-dependent brand) and is_version_dependent.
    if (vd) versionDependent += 1;
    if (sellerBrandKey(raw) !== key || keys.versionDependent(raw) !== vd) {
      wrong.push(['brand', raw, key, sellerBrandKey(raw), vd, keys.versionDependent(raw)]);
    }
  }
  assert.ok(versionDependent >= 100, `only ${versionDependent} version-dependent brands in the corpus`);
  for (const [raw, key, international] of corpus.domains) {
    if (sellerRegistrableDomain(raw) !== key || isInternationalDomain(raw) !== international) {
      wrong.push(['domain', raw, key, sellerRegistrableDomain(raw), international, isInternationalDomain(raw)]);
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
});
