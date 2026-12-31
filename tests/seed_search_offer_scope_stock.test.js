'use strict';

const { buildSeedSearchOfferScope } = require('../src/services/seedSearchOfferScope');

test('explicit seed stock scope requires affirmative availability', () => {
  const sql = buildSeedSearchOfferScope({ inStockOnly: true }, []);
  expect(sql).toContain("IN ('instock', 'available', 'true')");
  expect(sql).not.toContain('NOT IN');
});

test('unconstrained seed discovery has no availability predicate', () => {
  const sql = buildSeedSearchOfferScope({ inStockOnly: false }, []);
  expect(sql).not.toContain('availability');
});

test('US buyer scope binds the seed market even under currency-first recall', () => {
  const us = buildSeedSearchOfferScope({ buyerMarket: 'US', currency: 'USD' }, []);
  expect(us).toContain("upper(trim(market)) = 'US'");
  expect(us).toContain('priceValidUntil');
  expect(us).toContain('regexp_matches');
  expect(buildSeedSearchOfferScope({ buyerMarket: 'SG', currency: 'SGD' }, [])).not.toContain("upper(trim(market)) = 'US'");
});
