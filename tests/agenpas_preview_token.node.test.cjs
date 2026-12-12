'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { verifyLinkToken } = require('../src/agenpas/linkToken');
const { readPreviewDescription } = require('../src/agenpas/preview');

const purchaseId = 'ap_0123456789abcdef01234567';
const aud = 'https://pay.example';
const secret = 'test-agenpaz-preview-token-secret-32-bytes';
const now = 1_790_000_000_000;
const context = { purchaseId, agentId: 'agent_demo', userRef: 'usr_demo', now };
const env = {
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: secret, AGENPAS_PUBLIC_BASE_URL: aud, AGENPAS_LINK_TTL_SECONDS: '60',
};
const minter = createAgenpasLinkMinter({ env });
const read = (token, overrides) => readPreviewDescription({ token, purchaseId, aud, secret, now, ...overrides });
function issue(preview) {
  const link = minter.mintLink({ ...context, preview });
  const url = new URL(link.url);
  return { ...link, ref: url.searchParams.get('preview'), buyer: url.hash.slice(3) };
}

test('one checkout link carries independently scoped buyer and preview credentials', () => {
  const preview = { merchant: "O'Brien & Co.", quantity: 2, totalMinor: 8400, currency: 'USD',
    description: 'DO NOT DISPLAY', buyerName: 'Private Buyer', productName: 'Private item' };
  const { ref, buyer, expiresAt } = issue(preview);
  const expected = "O'Brien & Co. · 2 items · $84.00";
  assert.equal(read(ref), expected);
  assert.equal(read(ref, { now: now + 1_000 }), expected, 'a crawler retry does not consume the preview');
  assert.notEqual(issue(preview).ref, ref);
  assert.equal(verifyLinkToken(buyer, { purchaseId, aud, secret, now }).ok, true);
  assert.equal(verifyLinkToken(ref, { purchaseId, aud, secret, now }).ok, false);
  assert.equal(read(buyer), null);
  assert.equal(read(ref, { now: expiresAt * 1000 - 1 }), read(ref));
  assert.equal(read(ref, { now: expiresAt * 1000 }), null);
});

test('a preview cannot be moved to another purchase or origin, modified, or opened after a key rotation', () => {
  const { ref } = issue({ merchant: 'example.store', quantity: 1 });
  assert.equal(read(ref, { purchaseId: 'ap_123456789abcdef012345678' }), null);
  assert.equal(read(ref, { aud: 'https://other.example' }), null);
  assert.equal(read(ref, { secret: secret + 'rotated' }), null);
  const modified = ref.slice(0, 4) + (ref[4] === 'A' ? 'B' : 'A') + ref.slice(5);
  for (const invalid of [modified, ref + '=', ref.replace(/^p2\./, 'p1.'), 'p2.', 'p2.' + 'a'.repeat(1024), null, [ref]]) {
    assert.equal(read(invalid), null);
  }
});

test('the summary includes only known fields and respects the currency’s minor units', () => {
  const preview = { merchant: 'Example Store', quantity: 1 };
  assert.equal(read(issue(preview).ref), 'Example Store · 1 item');
  assert.match(read(issue({ ...preview, totalMinor: 12345, currency: 'COP' }).ref), /COP\s123\.45$/);
  assert.match(read(issue({ ...preview, totalMinor: 12345, currency: 'UGX' }).ref), /UGX\s123\.45$/);
  assert.equal(read(issue({ ...preview, totalMinor: 123, currency: 'JPY' }).ref), 'Example Store · 1 item · ¥123');
  // The backend stores three-decimal currencies in hundredths (tests/agenpas_money_scale_parity.node.test.cjs).
  assert.match(read(issue({ ...preview, totalMinor: 123, currency: 'KWD' }).ref), /KWD\s1\.23$/);
  assert.equal(read(issue({ ...preview, totalMinor: Number.MAX_SAFE_INTEGER, currency: 'USD' }).ref),
    'Example Store · 1 item · $90,071,992,547,409.91');
  assert.equal(read(issue({ ...preview, totalMinor: 0, currency: 'USD' }).ref), 'Example Store · 1 item · $0.00');
  assert.equal(read(issue({ ...preview, totalMinor: -0, currency: 'USD' }).ref), 'Example Store · 1 item · $0.00');
  assert.equal(read(issue({ merchant: 'Example Store', quantity: '1', totalMinor: -5, currency: 'USD' }).ref), 'Example Store');
  for (const totalMinor of [Number.MAX_SAFE_INTEGER + 1, 12.5, '12345', NaN]) {
    assert.equal(read(issue({ ...preview, totalMinor, currency: 'USD' }).ref), 'Example Store · 1 item');
  }
  assert.equal(read(issue({ ...preview, totalMinor: 123, currency: 'US' }).ref), 'Example Store · 1 item');
  assert.equal(read(issue({ ...preview, totalMinor: 123, currency: 'ZZZ' }).ref), 'Example Store · 1 item');
});

test('absent or unsuitable merchant metadata preserves the ordinary buyer link', () => {
  for (const preview of [undefined, {}, { quantity: 2 }, { merchant: 'a@b.example' }, { merchant: 'A\nstore' },
    { merchant: 'a'.repeat(97) }, { merchant: '<!--fake-->' }, { merchant: 'B\u202eank' }]) {
    const { url, ref, buyer } = issue(preview);
    assert.equal(ref, null);
    assert.equal(new URL(url).search, '');
    assert.equal(verifyLinkToken(buyer, { purchaseId, aud, secret, now }).ok, true);
  }
});
