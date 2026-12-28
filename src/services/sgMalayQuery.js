'use strict';

// A small, closed grammar for Malay shopping descriptions. Every word must be
// accounted for. Never strip an unknown name, qualifier, exclusion or number.
// The caller owns enrollment, market, filters and privacy checks on both texts.
const products = new Map();
function nouns(family, names, units = []) {
  for (const [ms, en] of Object.entries(names)) products.set(ms, { family, en, units });
}

const capacity = ['ml', 'mL', 'l', 'L'];
nouns('bottle', { 'botol air': 'water bottle', 'botol minuman': 'drinking bottle' }, capacity);
nouns('container', { 'bekas makanan': 'food container', 'kotak makan tengah hari': 'lunch box',
  'bekas simpanan': 'storage container', 'mangkuk adunan': 'mixing bowl' }, capacity);
nouns('cup', { 'cawan kopi': 'coffee cup', 'cawan penyukat': 'measuring cup', 'teko teh': 'teapot' }, capacity);
nouns('bakeware', { 'acuan kek': 'cake pan', 'loyang kek': 'cake pan' }, ['cm']);
nouns('grinder', { 'pengisar kopi': 'coffee grinder' });
nouns('rack', { 'rak rempah': 'spice rack', 'rak kasut': 'shoe rack', 'rak buku': 'bookshelf',
  'rak pinggan': 'dish rack', 'rak tuala': 'towel rack' }, ['cm']);
nouns('basket', { 'bakul pakaian kotor': 'laundry basket', 'bakul pakaian': 'laundry basket',
  'bakul simpanan': 'storage basket' }, ['l', 'L']);
nouns('bag', { 'beg galas': 'backpack', 'beg silang badan': 'crossbody bag', 'beg bahu': 'shoulder bag',
  'beg sukan': 'sports bag', 'beg komputer riba': 'laptop bag', 'beg solek': 'makeup bag' }, ['l', 'L']);
nouns('umbrella', { payung: 'umbrella' });
nouns('leash', { 'tali anjing': 'dog leash', 'tali kucing': 'cat leash' }, ['cm', 'm']);
nouns('gloves', { 'sarung tangan': 'gloves', 'sarung tangan berkebun': 'gardening gloves' });
nouns('linen', { 'sarung bantal': 'pillowcase', 'sarung kusyen': 'cushion cover',
  'tuala mandi': 'bath towel', 'tuala tangan': 'hand towel', selimut: 'blanket' });
nouns('mat', { 'tikar yoga': 'yoga mat', 'tikar senaman': 'exercise mat' }, ['mm', 'cm']);
nouns('brush', { 'berus gigi': 'toothbrush', 'berus solek': 'makeup brush' });
nouns('pencil', { 'pensel kening': 'eyebrow pencil', 'pensel mata': 'eyeliner pencil' });
nouns('mirror', { 'cermin solek': 'makeup mirror', 'cermin meja': 'table mirror' });
nouns('lamp', { 'lampu meja': 'desk lamp', 'lampu tidur': 'night light', 'lampu suluh': 'flashlight' });
nouns('fan', { 'kipas meja': 'desk fan', 'kipas tangan': 'hand fan' });
nouns('stand', { 'penyangga komputer riba': 'laptop stand', 'penyangga telefon': 'phone stand' });
nouns('tape', { 'pita pelekat': 'adhesive tape' }, ['mm', 'cm', 'm']);
nouns('paper', { 'kertas pembalut': 'wrapping paper' }, ['cm', 'm']);

// One value per slot. Family restrictions disambiguate terms such as kulit
// (leather for a bag, skin in other contexts). No token fallback.
const modifiers = new Map();
function terms(slot, families, translations) {
  for (const [ms, en] of Object.entries(translations)) modifiers.set(ms, { slot, families, en });
}
terms('material', ['brush', 'rack', 'basket', 'stand', 'container'], { buluh: 'bamboo', kayu: 'wooden' });
terms('material', ['bottle', 'cup', 'container'], { kaca: 'glass', seramik: 'ceramic' });
terms('material', ['bottle', 'cup', 'container', 'rack', 'bakeware'], { 'keluli tahan karat': 'stainless steel' });
terms('material', ['bottle', 'cup', 'container', 'bakeware'], { silikon: 'silicone' });
terms('material', ['bottle', 'cup', 'container', 'basket', 'rack'], { plastik: 'plastic' });
terms('material', ['mat'], { gabus: 'cork' });
terms('material', ['linen'], { sutera: 'silk', kapas: 'cotton' });
terms('material', ['bag', 'gloves', 'leash'], { kulit: 'leather', nilon: 'nylon' });
terms('feature', ['bag', 'gloves', 'pencil', 'mat', 'lamp', 'tape'], { 'kalis air': 'waterproof' });
terms('feature', ['bag', 'linen'], { berzip: 'zippered' });
terms('feature', ['stand', 'lamp', 'rack'], { 'boleh laras': 'adjustable' });
terms('feature', ['leash'], { 'boleh ditarik balik': 'retractable' });
terms('feature', ['lamp', 'fan', 'mirror', 'grinder'], { 'boleh dicas semula': 'rechargeable' });
terms('feature', ['grinder'], { manual: 'manual', elektrik: 'electric' });
terms('feature', ['umbrella'], { automatik: 'automatic' });
terms('feature', ['mirror'], { 'dengan lampu': 'lighted' });
terms('form', ['mirror'], { pembesar: 'magnifying' });
terms('form', ['basket', 'stand', 'rack', 'bag', 'mat', 'umbrella'], { 'boleh lipat': 'foldable', 'boleh dilipat': 'foldable' });
terms('form', ['umbrella'], { lipat: 'folding' });
terms('form', ['bakeware', 'container', 'mirror'], { bulat: 'round', 'segi empat tepat': 'rectangular' });
terms('form', ['tape'], { 'dua muka': 'double-sided' });
terms('form', ['rack'], { dapur: 'kitchen' });
terms('extra', ['basket', 'container', 'cup'], { 'dengan penutup': 'with lid' });
terms('color', null, { merah: 'red', biru: 'blue', hijau: 'green', hitam: 'black', putih: 'white', kuning: 'yellow' });

// Try the longest whole phrase first, bounded by the declared vocabularies.
const maxPhraseWords = [...products.keys(), ...modifiers.keys()]
  .reduce((max, phrase) => Math.max(max, phrase.split(' ').length), 0);

function take(words, vocabulary) {
  for (let size = Math.min(maxPhraseWords, words.length); size > 0; size--) {
    const entry = vocabulary.get(words.slice(0, size).join(' '));
    if (entry) {
      words.splice(0, size);
      return entry;
    }
  }
  return null;
}

function renderSgMalayQuery(query) {
  if (typeof query !== 'string' || query.length > 100 || /[^A-Za-z0-9 ]/.test(query)) return null;
  // Only sentence-initial capitalization is folded. Preserve SI case and digits
  // literally. Never infer a unit, decimal, range, count or model number.
  const measure = / ([1-9][0-9]{0,3}) ?(ml|mL|l|L|mm|cm|m)$/.exec(query);
  const words = query.slice(0, measure?.index).replace(/^[A-Z]/, c => c.toLowerCase()).split(' ');
  if (words.length > 12 || words.includes('')) return null;
  const roll = words[0] === 'gulungan';
  if (roll) words.shift();
  const item = take(words, products);
  if (!item || (roll && item.family !== 'tape' && item.family !== 'paper')) return null;
  if (measure && !item.units.includes(measure[2])) return null;
  const parts = Object.create(null);
  while (words.length) {
    const term = take(words, modifiers);
    if (!term || parts[term.slot] || (term.families && !term.families.includes(item.family))) return null;
    parts[term.slot] = term.en;
  }
  return [measure && `${measure[1]} ${measure[2]}`, roll && 'roll of', parts.feature, parts.form,
    parts.color, parts.material, item.en, parts.extra].filter(Boolean).join(' ');
}

module.exports = { renderSgMalayQuery };
