'use strict';

// src/selection/productUrl.js: every in-scope way a Shopify product link is shared collapses onto one canonical key,
// and anything that could name a different product, variant or market is refused. Parsing only; no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const { canonicalProductUrl, REASON } = require('../src/selection/productUrl');

const CANON = 'https://shop.example/products/glow-serum';

test('shared shapes of one product page canonicalize to the same key', () => {
  const shapes = [
    'https://shop.example/products/glow-serum',
    'https://shop.example/products/glow-serum/',
    'https://SHOP.example/products/Glow-Serum',
    'https://shop.example/collections/skincare/products/glow-serum',
    'https://shop.example/en-us/products/glow-serum',
    'https://shop.example/en-US/collections/new/products/glow-serum',
    'https://shop.example/products/glow-serum?utm_source=chance&utm_medium=app&utm_campaign=x-1',
    'https://shop.example/products/glow-serum?srsltid=AfmBOooq3Xk_n-9z',
    'https://shop.example/products/glow-serum?_pos=1&_sid=4f2a1c&_ss=r',
    'https://shop.example/products/glow-serum?_psq=serum&_fid=ab12&ref=homepage',
    'https://shop.example/products/glow-serum?pr_prod_strat=e5&pr_rec_id=9a&pr_rec_pid=1&pr_ref_pid=2&pr_seq=uniform',
    'https://shop.example/products/glow-serum?gclid=Cj0K&fbclid=IwAR&msclkid=7&ttclid=E',
    'https://shop.example/products/glow-serum?utm_source=x#utm_content=y',
    'https://shop.example/products/glow-serum?_gsid=Ab1-x&utm_source=shopify&utm_medium=catalog',
    'https://shop.example/products/glow-serum?shcgid=01cat&shclid=c-9_x.y~z',
    'https://shop.example/products/glow-serum?',
    'https://shop.example/products/glow-serum#',
  ];
  for (const url of shapes) {
    const out = canonicalProductUrl(url);
    assert.equal(out.ok, true, url);
    assert.equal(out.product_url, CANON, url);
    assert.equal(out.handle, 'glow-serum', url);
    assert.equal(out.variant_id, null, url);
  }
});

test('the tags of Shopify\'s catalog search never change the variant, and only their exact spelling is dropped', () => {
  const tags = '_gsid=Ab1-x&shcgid=01cat&shclid=c-9_x.y~z';
  assert.equal(canonicalProductUrl(`${CANON}?variant=42&${tags}`).variant_id, '42');
  assert.equal(canonicalProductUrl(`${CANON}?variant=42&${tags}`, { variantId: '43' }).reason, REASON.VARIANT_CONFLICT);
  for (const query of ['SHCGID=x', '%73hcgid=x', 'gsid=x', 'shclid2=x', 'shclid=a;variant=43', 'shclid=a?variant=43', `_gsid=${'a'.repeat(513)}`,
    `${tags}&color=red`]) {
    assert.deepEqual(canonicalProductUrl(`${CANON}?${query}`), { ok: false, reason: REASON.UNKNOWN_PARAMETER }, query);
  }
});

test('the locale subfolder is reported, never silently dropped', () => {
  assert.equal(canonicalProductUrl('https://shop.example/en-us/products/glow-serum').locale, 'en-us');
  assert.equal(canonicalProductUrl('https://shop.example/es-us/products/glow-serum').locale, 'es-us');
  assert.equal(canonicalProductUrl(CANON).locale, null);
});

test('a non-US or language-only subfolder is refused: it can change the price context', () => {
  for (const url of [
    'https://shop.example/en-ca/products/glow-serum',
    'https://shop.example/en-gb/collections/x/products/glow-serum',
    'https://shop.example/fr/products/glow-serum',
    'https://shop.example/en/products/glow-serum',
  ]) {
    assert.deepEqual(canonicalProductUrl(url), { ok: false, reason: REASON.UNSUPPORTED_LOCALE }, url);
  }
});

test('www. is kept in the canonical URL (the store may not redirect) and stripped in the host key', () => {
  const out = canonicalProductUrl('https://www.shop.example/products/glow-serum');
  assert.equal(out.product_url, 'https://www.shop.example/products/glow-serum');
  assert.equal(out.host, 'www.shop.example');
  assert.equal(out.host_key, 'shop.example');
  assert.equal(canonicalProductUrl('https://www.www.shop.example/products/a').ok, false);
});

test('a variant in the URL or held by the caller is kept; conflicts and duplicates are refused', () => {
  assert.equal(canonicalProductUrl(CANON + '?variant=4123').variant_id, '4123');
  assert.equal(canonicalProductUrl(CANON + '#variant=4123').variant_id, '4123');
  assert.equal(canonicalProductUrl(CANON + '?utm_source=a&variant=4123').variant_id, '4123');
  assert.equal(canonicalProductUrl(CANON, { variantId: '4123' }).variant_id, '4123');
  assert.equal(canonicalProductUrl(CANON + '?variant=4123', { variantId: '4123' }).variant_id, '4123');
  for (const [url, opts] of [
    [CANON + '?variant=4123', { variantId: '999' }],
    [CANON + '?variant=4123&variant=4123', {}],
    [CANON + '?variant=4123#variant=999', {}],
    [CANON + '?variant=0123', {}],
    [CANON + '?variant=', {}],
    [CANON + '?variant=12345678901234567890123', {}],
    [CANON, { variantId: 4123 }],
    [CANON, { variantId: '0' }],
  ]) {
    assert.deepEqual(canonicalProductUrl(url, opts), { ok: false, reason: REASON.VARIANT_CONFLICT }, url);
  }
});

test('any key not on the named tracking list is refused, including look-alikes', () => {
  for (const suffix of [
    '?color=blue',
    '?variant=1&redirect=evil',
    '?%76ariant=1',
    '?UTM_SOURCE=x',
    '?utm_=x',
    '?utm_source=a"b',
    '?selling_plan=7',
    '?_pos=1&view=quick',
    '?ref=' + 'a'.repeat(513),
    '?utm_source=<x>',
    '#cart',
  ]) {
    assert.deepEqual(canonicalProductUrl(CANON + suffix), { ok: false, reason: REASON.UNKNOWN_PARAMETER }, suffix);
  }
});

test('paths that are not one product page are refused', () => {
  for (const url of [
    'https://shop.example/cart/111:1',
    'https://shop.example/products/glow-serum/../other',
    'https://shop.example/products/',
    'https://shop.example/products/a/b',
    'https://shop.example/products/%EA%B8%80',
    'https://shop.example/collections/x',
    'https://shop.example/en-us-x/products/a',
    'https://shop.example/pages/products/a',
    'https://shop.example',
  ]) {
    assert.deepEqual(canonicalProductUrl(url), { ok: false, reason: REASON.UNSUPPORTED_PATH }, url);
  }
});

test('non-https, userinfo, ports, IP literals and non-ASCII are refused as invalid', () => {
  for (const url of [
    'http://shop.example/products/a',
    'https://u@shop.example/products/a',
    'https://shop.example:443/products/a',
    'https://127.0.0.1/products/a',
    'https://localhost/products/a',
    'https://shop.example/products/a\n',
    'https://shop.example/products/glöw',
    'https://' + 'a'.repeat(250) + '.example/products/a',
    'shop.example/products/a',
    '',
    'x'.repeat(2049),
  ]) {
    assert.deepEqual(canonicalProductUrl(url), { ok: false, reason: REASON.INVALID_URL }, url);
  }
  for (const value of [undefined, null, 42, {}, ['https://shop.example/products/a']]) {
    assert.deepEqual(canonicalProductUrl(value), { ok: false, reason: REASON.INVALID_URL });
  }
});
