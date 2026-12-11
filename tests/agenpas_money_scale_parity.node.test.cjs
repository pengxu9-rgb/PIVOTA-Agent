'use strict';

// PARITY: the page's money formatter (src/agenpas/assets/money.js, shared by the chat preview and the checkout) reads
// minor units on the backend's scale, not ISO 4217's: whole units for the Reap ledger's `_ZERO_DECIMAL_CURRENCIES`
// (services/reap_webhooks.py), hundredths for every other currency, three-decimal ones (KWD, BHD ...) included. The
// list is read into tests/fixtures/agenpas_backend_final_codes.backend.json (`reap_zero_decimal_currencies`) by
// scripts/agenpas/extract_backend_final_codes.py at the pinned commit. A currency the backend moves fails here once
// the fixture is regenerated: until money.js follows, its amounts would show 100x off. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { formatPurchaseMoney, ZERO_DECIMAL_CURRENCIES } = require('../src/agenpas/assets/money');

const MIRROR = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agenpas_backend_final_codes.backend.json'), 'utf8'));

test("money.js's whole-unit currencies are the Reap ledger's", () => {
  const backend = MIRROR.reap_zero_decimal_currencies;
  assert.ok(Array.isArray(backend) && backend.length > 0 && backend.every((c) => /^[A-Z]{3}$/.test(c)));
  assert.deepEqual([...ZERO_DECIMAL_CURRENCIES].sort(), [...backend].sort());
});

test('every other currency, three-decimal ones included, is read in hundredths', () => {
  for (const currency of MIRROR.reap_zero_decimal_currencies) {
    assert.match(formatPurchaseMoney(12345, currency, 'en-US'), /12,345$/, currency);
  }
  for (const currency of ['USD', 'COP', 'UGX', 'HUF', 'KWD', 'BHD', 'JOD', 'OMR', 'TND', 'IQD', 'LYD']) {
    assert.match(formatPurchaseMoney(12345, currency, 'en-US'), /123\.45$/, currency);
  }
});
