'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let titleCandidate;
before(async () => {
  ({ titleCandidate } = await import('../mcp-server/src/hostedTitleCandidate.js'));
});

const item = (title, brand) => Object.freeze({ title, brand });
const ready = () => true;
const tryLater = (query, title, brand) =>
  titleCandidate(query, [item('unrelated'), item(title, brand)], ready);

test('a materially incomplete lead allows a later complete title for inspection in the original order', () => {
  for (const [query, lead, title, brand] of [
    ['White wireless earbuds', 'Wireless Earbuds', 'ACME® White Wireless Earbuds', 'Acme'],
    ['stainless steel garlic press', 'Garlic press', 'Stainless Steel – Garlic Press'],
    ['블루 실리콘 수영모', '블루 수영모', '가람™ 블루 실리콘 수영모', '가람'],
    ['不鏽鋼壓蒜器', '塑膠壓蒜器', '不鏽鋼壓蒜器'],
    ['ステンレス製計量スプーン', 'ステンレス製ボトル', 'ステンレス製計量スプーン'],
    ['case for Phone 15 Pro', 'Case for Phone 15', 'Case for Phone １５ Pro'],
    ['2m HDMI cable', '12m HDMI cable', '2m HDMI cable'],
    ['2m HDMI cable', '1/2m HDMI cable', '2m HDMI cable'],
    ['lens for X2', 'Lens for X20', 'lens for X2'],
  ]) {
    const rows = Object.freeze([item(lead), item(title, brand), item(title, brand)]);
    assert.equal(titleCandidate(query, rows, ready), 2, query);
    assert.equal(titleCandidate(query, rows, (row, i) => row === rows[2] && i === 2), 3);
    assert.equal(titleCandidate(query, rows, () => 1), 0);
    assert.equal(titleCandidate(query, rows), 0);
  }
});

test('keep a plausible lead where spacing, punctuation or term order is the only weakness', () => {
  for (const [query, first] of [
    ['stainless steel garlic press', 'Garlic Press, Stainless Steel'],
    ['white wireless earbuds', 'ACME White Wireless Earbuds — Edition'],
    ['2m HDMI cable', 'HDMI cable — 2 m'],
    ['2.5m HDMI cable', '2.5m HDMI cable'],
    ['SM-500 camera', 'Camera SM500'],
    ['不鏽鋼壓蒜器', '壓蒜器（不鏽鋼）'],
    ['블루 실리콘 수영모', '블루실리콘 수영모'],
  ]) {
    assert.equal(titleCandidate(query, [item(first), item(query)], () => assert.fail('no comparison needed')), 0);
  }
});

test('no new inspection hint for accessories, reordered or extra words, models, units or altered quantities', () => {
  for (const [query, title, brand] of [
    ['wireless earbuds', 'Charging case for wireless earbuds'],
    ['wireless earbuds', 'Wireless earbuds | replacement pads'],
    ['wireless earbuds', 'Acme: Wireless earbuds - case', 'Acme'],
    ['wireless earbuds', 'Case for Wireless earbuds', 'Case for'],
    ['blue swim cap', 'Dark Blue swim cap', 'Dark'],
    ['blue swim cap', 'Not: Blue swim cap', 'Not'],
    ['blue swim cap', 'ACME® Blue swim cap', 'Other'],
    ['蓝色硅胶泳帽', '不是 蓝色硅胶泳帽', '不是'],
    ['wireless earbuds', 'Incompatible wireless earbuds'],
    ['white wireless earbuds', 'white non-wireless earbuds'],
    ['cotton crew socks', 'Crew socks, cotton'],
    ['steel steel bowl', 'steel bowl'],
    ['silicone swim cap', 'silicone swim cap + case'],
    ['ステンレス製計量スプーン', '非ステンレス製計量スプーン'],
    ['不鏽鋼壓蒜器', '不鏽鋼壓蒜器配件'],
    ['블루 실리콘 수영모', '블루 실리콘 수영모 케이스'],
    ['ear pads for WH-1000XM5', 'Ear pads for WH-1000XM5S'],
    ['phone 15 pro', 'phone 15 pro max'],
    ['phone 15 pro', 'phone 15'],
    ['2m HDMI cable', '1/2m HDMI cable'],
    ['2m HDMI cable', '1.2m HDMI cable'],
    ['2m HDMI cable', '2m HDMI cable (6ft)'],
    ['2m HDMI cable', '2m HDMI cable 2-pack'],
    ['2m HDMI cable', '2m HDMI cable - 3m'],
    ['20 tea bags', '20-40 tea bags'],
    ['0.5mm pen refills', '05mm pen refills'],
    ['cream 1 5ml', 'cream 1,5ml'],
    ['22 mm strap', '2² mm strap'],
  ]) assert.equal(tryLater(query, title, brand), 0, title);
});

test('abstain on unsafe input, malformed pages and insufficient query evidence', () => {
  for (const query of [null, {}, '', '12 345', '杯', 'shampoo', 'blue\u200B cap', 'blue\ncap',
    'https://example.com', 'blue ' + 'a'.repeat(196)]) {
    assert.equal(tryLater(query, query), 0);
  }
  const q = 'blue swim cap';
  for (const rows of [null, [], {}, [item(q)], [null, item(q)], [item(''), item(q)],
    [item('other'), null, {}, item('blue\u200b swim cap')], [item('other'), ...Array(10).fill(item(q))]]) {
    assert.equal(titleCandidate(q, rows, ready), 0);
  }
});
