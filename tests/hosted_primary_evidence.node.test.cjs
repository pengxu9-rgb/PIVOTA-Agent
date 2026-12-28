'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { preparePrimaryTitleSupport, primaryTitleSupport, primaryTitleFirst } = require('../src/services/hostedPrimaryEvidence');
const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');

test('do not override the query owner, offer identity, health exclusions or a stronger first title', () => {
  const query = 'repair shampoo';
  const contract = buildSearchQualityContract({ rawQuery: query, market: 'US', allowContextBinding: false });
  const base = { currency: 'USD', price: 12, in_stock: true, merchant_id: 'shop', canonical_product_ref: {},
    source: 'canonical_chain', catalog_track: 'external_referral', readiness_tier: 'referral_only' };
  const lead = { ...base, title: 'Deep Repair Shampoo', canonical_product_ref: {} };
  const candidate = { ...base, title: 'Repair Shampoo' };
  const rows = [lead, candidate];
  const offers = new WeakMap([[base.canonical_product_ref, candidate]]);
  const rank = (list, policy) => primaryTitleFirst(list, query, policy, offers);
  assert.equal(rank(rows, contract)[0], candidate);
  const mixed = [{ ...lead, catalog_track: 'merchant_checkout' }, candidate];
  assert.equal(rank(mixed, contract), mixed);
  for (const hard of [{ market: 'SG' }, { brand: 'Zephyr' }, { exclusions: ['oil'] },
    { exact_product_anchor: 'A' }, { fragrance_free_skincare: true }]) {
    assert.equal(rank(rows, { ...contract, hard_constraints: { ...contract.hard_constraints, ...hard } }), rows);
  }
  for (const override of [{ query_class: 'brand_search' }, { effective_query: 'shampoo' },
    { query_understanding: null }, { target_domain: 'general' },
    { query_understanding: { ...contract.query_understanding, risk_flags: ['hold'] } }]) {
    assert.equal(rank(rows, { ...contract, ...override }), rows);
  }
  for (const change of [{ price: 0 }, { price: 11 }, { currency: 'EUR' }, { in_stock: false },
    { canonical_product_ref: {} }, { merchant_id: 'other' }, { commerce_suppressed: true }]) {
    assert.equal(rank([lead, { ...candidate, ...change }], contract)[0], lead);
  }
  const stronger = { ...lead, title: query };
  const branded = { ...candidate, title: 'Zephyr Repair Shampoo', brand: 'Zephyr' };
  offers.set(base.canonical_product_ref, branded);
  assert.equal(rank([stronger, branded], contract)[0], stronger);
  for (const request of ['pregnancy safe shampoo', 'sulfate free shampoo', 'shampoo alternative', '敏感肌洗髮精']) {
    const claim = { ...candidate, title: request, description: 'Do not use during pregnancy. Contains sulfate.' };
    offers.set(base.canonical_product_ref, claim);
    const policy = { ...contract, effective_query: request, query_understanding: { ...contract.query_understanding, raw_query: request } };
    assert.equal(primaryTitleFirst([lead, claim], request, policy, offers)[0], lead, request);
  }
  // Being in the same category cannot prove a requested function or override a negative.
  for (const request of ['修護洗髮精', '無香料洗髮精', '不需要洗发水', '洗发水和发膜', '洗发水按压泵']) {
    const rows = [lead, { ...candidate, title: 'Repair Shampoo Dispenser' },
      { ...candidate, canonical_product_ref: {}, title: 'Scented Shampoo' }];
    const policy = buildSearchQualityContract({ rawQuery: request, market: 'US', allowContextBinding: false });
    const refs = new WeakMap(rows.map(row => [row.canonical_product_ref, row]));
    assert.equal(primaryTitleFirst(rows, request, policy, refs), rows, request);
  }
});

test('only literal title evidence gets credit, independently of the language of the query', () => {
  for (const [query, actual, rearranged, distractor] of [
    ['unscented hand cream', 'UNSCENTED   HAND CREAM', 'Hand Cream (Unscented)', 'Olive Hand Cream'],
    ['fragrance-free body lotion', 'Fragrance-Free Body Lotion', 'Body Lotion — Fragrance-Free', 'Body Lotion Pump'],
    ['清爽 身體乳', '清爽 身體乳', '身體乳（清爽）', '身體乳'],
    ['無香料 ハンドクリーム', '無香料　ハンドクリーム', 'ハンドクリーム、無香料', 'アイクリーム'],
    ['무향 핸드 크림', '무향 핸드 크림', '핸드 크림 - 무향', '핸드 크림'],
  ]) {
    const score = preparePrimaryTitleSupport(query);
    const literal = Object.freeze({ title: actual });
    assert.equal(score(literal), 2, query);
    assert.equal(score({ title: rearranged }), 1, query);
    assert.equal(score({ title: 'Zephyr ' + rearranged, brand: 'Zephyr' }), 1, query);
    assert.equal(score({ title: 'Zephyr ' + actual, brand: 'Zephyr' }), 1, query);
    assert.equal(score({ title: distractor }), 0, query);
    assert.equal(primaryTitleSupport(query, literal), 2);
  }
});

test('keep the complete spelling, accents, brand boundaries, measurements and model suffixes', () => {
  for (const request of ['無香料のハンドクリーム', '修護洗髮精', '무향핸드크림', 'Café crème', 'Velour V-50']) {
    assert.equal(primaryTitleSupport(request, { title: request.normalize('NFD') }), 2);
  }
  for (const [request, title] of [
    ['Café crème', 'Cafe creme'], ['修護洗髮精', 'Repair shampoo'],
    ['무향핸드크림', '핸드크림'], ['無香料のハンドクリーム', 'Unscented hand cream'],
    ['Velour V-50', 'Velour V-50 Max'], ['Velour V-50', 'Velour V-500'],
    ['Cable 2m', 'Cable 1/2m'], ['Cable 2m', 'Cable 1~2m'], ['Cable 2m', '2m, Cable'],
    ['Repair repair shampoo', 'Repair shampoo'], ['Body lotion', 'Lotion Body'],
    ['black cotton socks', 'black socks cotton'], ['hand cream', 'Creamy hand cream'],
  ]) assert.equal(primaryTitleSupport(request, { title }), 0, title);
});

test('one title must carry the full request without text from offers, options or search explanations', () => {
  const query = 'fragrance-free body lotion';
  const score = preparePrimaryTitleSupport(query);
  for (const title of [
    'Body Lotion', 'Lotion with fragrance free gift', 'Body Lotion (THC free)',
    'Body lotion fragrance-free refill', 'Dispenser for fragrance-free body lotion',
    'Not fragrance-free body lotion', 'Fragrance-free body lotion - scented version',
    'Body Lotion (Fragrance-Free', 'Body Lotion, Fragrance-Free)', 'Body lotion – Fragrance',
  ]) {
    const candidate = Object.freeze({ title, description: query, brand: 'Fragrance-Free', category: query,
      canonical_title: query, recommendation_reason: query, variants: [{ title: 'fragrance-free' }, { title: 'body lotion' }],
      offers: [{ name: query }], attributes: { pivota: { relevance: { matched_query: query } } } });
    assert.equal(score(candidate), 0, title);
  }
  assert.equal(score({ title: 'Not fragrance-free body lotion', brand: 'Not' }), 0);
});

test('malformed fields, withheld cards and ambiguous requests cannot earn evidence', () => {
  for (const query of [null, '', {}, 'a'.repeat(201), 'body', 'red or blue', 'not body lotion',
    'exclude hand cream', '無香料以外', '不要面霜', '핸드 크림 제외', 'body\u200b lotion',
    'address 123 main street', 'body cream 12125550123', 'mail buyer@example.com']) {
    assert.equal(preparePrimaryTitleSupport(query), null, String(query));
  }
  const score = preparePrimaryTitleSupport('body lotion');
  for (const value of [null, undefined, [], { title: 1 }, { title: 'x'.repeat(513) }, { title: 'body\u200b lotion' }]) {
    assert.equal(score(value), null);
  }
  for (const fields of [{ in_stock: false }, { available: false }, { commerce_suppressed: true },
    { catalog_track: 'citation' }, { source_unavailable_v1: {} }, { transaction_ready: false },
    { variants_incomplete: true }, { offers_incomplete: true }, { requested_option_confirmed: false }]) {
    assert.equal(score({ title: 'body lotion', ...fields }), null);
  }
});
