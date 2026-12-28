'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderSgMalayQuery: render } = require('../src/services/sgMalayQuery');

// Synthetic requests from the two Singapore panels. Each expected wording was
// written before implementing this renderer. No provider data is needed.
const descriptions = [
  ['berus gigi buluh', 'bamboo toothbrush'],
  ['lampu meja boleh dicas semula', 'rechargeable desk lamp'],
  ['pengisar kopi manual', 'manual coffee grinder'],
  ['tikar yoga gabus', 'cork yoga mat'],
  ['pensel kening kalis air', 'waterproof eyebrow pencil'],
  ['sarung bantal sutera', 'silk pillowcase'],
  ['bakul pakaian kotor boleh lipat dengan penutup', 'foldable laundry basket with lid'],
  ['sarung tangan berkebun kalis air', 'waterproof gardening gloves'],
  ['tali anjing boleh ditarik balik', 'retractable dog leash'],
  ['cermin solek pembesar dengan lampu', 'lighted magnifying makeup mirror'],
  ['beg silang badan kulit berzip', 'zippered leather crossbody bag'],
  ['penyangga komputer riba boleh laras', 'adjustable laptop stand'],
];
const measurements = [
  ['botol air kaca 500 ml', '500 ml glass water bottle'],
  ['beg galas 20 L', '20 L backpack'],
  ['acuan kek bulat 20 cm', '20 cm round cake pan'],
  ['gulungan pita pelekat dua muka 10 m', '10 m roll of double-sided adhesive tape'],
];

function abstains(inputs) {
  for (const query of inputs) assert.equal(render(query), null, JSON.stringify(query));
}

test('retains the item, modifiers and quantities in the reviewed Singapore descriptions', () => {
  for (const [ms, en] of [...descriptions, ...measurements]) {
    assert.equal(render(ms), en, ms);
    assert.equal(render(en), null, en);
  }
});

test('composes modifiers on different nouns and preserves new measurements', () => {
  assert.equal(render('berus gigi'), 'toothbrush');
  assert.equal(render('beg galas'), 'backpack');
  assert.equal(render('penyangga komputer riba boleh lipat'), 'foldable laptop stand');
  assert.equal(render('beg galas kalis air 25 L'), '25 L waterproof backpack');
  assert.equal(render('botol air keluli tahan karat 750 ml'), '750 ml stainless steel water bottle');
  assert.equal(render('Berus gigi buluh'), 'bamboo toothbrush');
  assert.equal(render('payung lipat automatik'), 'automatic folding umbrella');
  assert.equal(render('rak rempah dapur'), 'kitchen spice rack');
  assert.equal(render('sarung tangan kulit hitam'), 'black leather gloves');
  assert.equal(render('bekas makanan bulat kaca dengan penutup 800 ml'), '800 ml round glass food container with lid');
  for (const [ms, en] of measurements) {
    for (const n of [6, 14, 27]) {
      assert.equal(render(ms.replace(/\d+/, String(n))), en.replace(/\d+/, String(n)));
    }
  }
});

test('matches the four-word lunch box phrase and still requires a complete interpretation', () => {
  assert.equal(render('kotak makan tengah hari'), 'lunch box');
  assert.equal(render('kotak makan tengah hari dengan penutup 500 ml'), '500 ml lunch box with lid');
  abstains([
    'kotak makan tengah', 'kotak makan tengah hari xuvora dengan penutup 500 ml',
    'kotak makan tengah hari merah biru', 'kotak makan tengah hari 500 cm',
  ]);
});

test('keeps roll format explicit and binds each attribute to the right kind of product', () => {
  assert.equal(render('gulungan kertas pembalut merah 5 m'), '5 m roll of red wrapping paper');
  assert.equal(render('pita pelekat dua muka 12 mm'), '12 mm double-sided adhesive tape');
  assert.equal(render('tikar senaman gabus 5 mm'), '5 mm cork exercise mat');
  abstains([
    'gulungan beg galas 20 L', 'gulungan tikar yoga 80 cm', 'gulungan gulungan pita pelekat',
    'lampu meja kulit', 'berus gigi kulit', 'pensel mata boleh dicas semula',
    'beg galas merah biru', 'pengisar kopi manual elektrik', 'beg galas berzip kalis air',
    'payung lipat boleh dilipat', 'bakul pakaian dengan penutup dengan penutup',
  ]);
});

test('preserves the unit and numeral without rounding or converting', () => {
  for (const unit of ['ml', 'mL']) {
    for (const sep of ['', ' ']) {
      assert.equal(render('botol air kaca 375' + sep + unit), '375 ' + unit + ' glass water bottle');
    }
  }
  assert.equal(render('beg galas 24l'), '24 l backpack');
  assert.equal(render('acuan kek bulat 22cm'), '22 cm round cake pan');
});

test('leaves brand and model identities, invented models and mixed language untouched', () => {
  abstains([
    'penapis udara Xiaomi 4 Lite', 'pembesar suara Marshall Emberton II', 'kamera aksi GoPro HERO12 Black',
    'tetikus Logitech M650', 'kompas Xuvora QZ7169', 'krim tangan Zevulin ZQ514',
    'bekas makanan stainless steel', 'tuala mandi microfiber', 'botol air glass 500 ml',
    'beg galas north face 20 L', 'beg galas X20', 'beg galas M650', 'beg galas 20L Pro',
    'berus gigi Buluh', 'beg galas KALIS AIR', 'beg galas waterproof 20 L',
  ]);
});

test('refuses to infer polarity, safety, availability, seller or price constraints', () => {
  abstains([
    'gel mandian tanpa pewangi', 'gula-gula getah tanpa gula', 'bedak bayi tanpa talkum',
    'beg galas tidak kalis air', 'bukan beg galas', 'bakul pakaian kotor tanpa penutup',
    'botol air kaca bebas bpa', 'berus gigi buluh untuk alahan', 'beg galas bukan kulit',
    'beg galas 20 L dalam stok', 'beg galas murah', 'beg galas dari kedai saya',
    'beg galas di bawah 20', 'beg galas kurang daripada 20 L', 'beg galas 20 L SGD 40',
    'beg galas $20', 'beg galas RM20', 'beg galas harga 20 L', 'beg galas 20 L <50',
  ]);
});

test('accepts no bare, compound, malformed, ambiguous or incompatible measurement', () => {
  abstains([
    '20 L', '20 L beg galas', 'beg galas 20', 'beg galas L', 'beg galas 20 L 30 L',
    'beg galas 20 x 30 cm', 'beg galas 20 L x2', 'botol air kaca 2x500 ml',
    'botol air kaca 500 ml 2 pek', 'acuan kek bulat 20 cm atau 25 cm', 'acuan kek bulat 30 ml',
    'botol air kaca 500 cm', 'gulungan pita pelekat dua muka 10 L', 'berus gigi buluh 15 L',
    'acuan kek bulat 20 CM', 'botol air kaca 500 ML', 'beg galas 2XL', 'tali anjing 10 M',
    'sarung bantal 10 L', 'botol air 20 cm', 'botol air 500 ML',
    ...['0', '0001', '020', '-2', '+20', '2.5', '2,5', '1/2', '1e2', '20-25', '20 25', '10000',
      '88888888', '２５', '٢٥'].map(n => 'beg galas ' + n + ' L'),
  ]);
});

test('requires a complete interpretation and never drops an unknown word at any position', () => {
  for (const [ms] of [...descriptions, ...measurements]) {
    const words = ms.split(' ');
    for (let i = 0; i <= words.length; i++) {
      const changed = [...words.slice(0, i), 'xuvora', ...words.slice(i)].join(' ');
      assert.equal(render(changed), null, changed);
    }
  }
  abstains([
    'beg galas kalis', 'lampu meja boleh dicas', 'berus gigi buluh buluh',
    'botol air kaca keluli tahan karat', 'beg galas beg galas', 'beg galas dan berus gigi',
    'beg galas dengan penutup atau berzip', 'sarung bantal sutera kalis', 'tikar yoga gabus berus gigi',
    'beg galas constructor', 'berus gigi __proto__', 'toString', 'kalis air',
  ]);
});

test('abstains on sensitive text and hidden or malformed characters without cleaning the query', () => {
  abstains([
    'beg galas buyer@example.test', 'beg galas +65 5555 0101', 'beg galas example.shop',
    'beg galas 10 Main Street', 'beg galas kata laluan', 'beg galas pin 1234',
    'beg galas 20 L\n', 'beg\tgalas', 'beg\u00a0galas', 'beg ga\u200blas', 'beg galas\0',
    'beg galas 20\u202e L', 'beg galas 20 L\ufeff', 'beg galas 20 L\ud800',
    'botol air kaca 500 ｍｌ', 'beg galas 20 ℓ', 'beg galas  20 L',
  ]);
});

test('never coerces objects or renders a truncated prefix of an oversized request', () => {
  for (const value of [null, undefined, 20, false, ['beg galas'], Symbol('query'),
    { toString() { throw new Error('input must be a string'); } }]) {
    assert.equal(render(value), null);
  }
  abstains(['', ' ', 'beg galas 20 L' + ' '.repeat(500) + 'tanpa kulit']);
  assert.equal(render('beg galas ' + '1'.repeat(100000) + ' L'), null);
  assert.equal(render('beg galas 20 L'), '20 L backpack');
});
