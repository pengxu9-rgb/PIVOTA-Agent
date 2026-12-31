'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNameSearchQuery, computeNameMatch } = require('../src/services/catalogNameSearch');
const { titleConceptAlternatives } = require('../src/services/catalogTitleConcepts');

const match = (query, title, other = {}) =>
  computeNameMatch({source_table:'catalog_products', title, ...other}, parseNameSearchQuery(query));

test('whole title concepts can match across spellings and scripts without claiming an exact title', () => {
  for (const title of ['Ascorbic Acid Serum','维生素C Serum','維生素C Serum','ビタミンC Serum','비타민C Serum']) {
    const m = match('vitamin c serum', title);
    assert.equal(m.modifier_hits, 2, title);
    assert.equal(m.exact, false);
    assert.equal(m.tier, 2);
  }
  assert.equal(match('glycerin cream','Glycerine Cream').modifier_hits, 1);
  const [group] = titleConceptAlternatives(parseNameSearchQuery('vitamin c serum'));
  assert.equal(group[0], 'vitamin c');
  assert.ok(group.includes('ascorbic acid'));
});

test('a different acid, a family name or a brand cannot satisfy an ingredient', () => {
  assert.equal(match('ascorbic acid serum','Azelaic Acid Serum').modifier_hits,0);
  assert.equal(match('ceramide NP cream','Ceramide Cream').modifier_hits,0);
  assert.equal(match('ceramide NP cream','Ceramide NP Cream').modifier_hits,2);
  const brandOnly = match('vitamin c serum','Serum', {brand:'Vitamin C', description:'Vitamin C Serum'});
  assert.equal(brandOnly.modifier_hits,0);
  assert.equal(brandOnly.exact,false);
  assert.equal(brandOnly.modifier_score,0);
  assert.equal(match('vitamin c serum','Vitamin E Serum').modifier_hits,0);
  assert.equal(match('vitamin c serum','Vitamin C Moisturizer'),null);
  assert.equal(match('vitamin c serum','Brightening Serum', {product_payload:{variants:[{title:'Vitamin C'}]}}).modifier_hits,0);
});

test('negative mentions, stand-ins, contradictory and missing product identity do not earn evidence', () => {
  for (const title of ['Vitamin C-Free Serum','No Added Ascorbic Acid Serum','Vitamin C Alternative Serum']) {
    assert.equal(match('vitamin c serum',title),null,title);
  }
  assert.equal(match('retinol serum','Retinol-Like Serum'),null);
  assert.equal(match('niacinamide serum','나이아신아마이드프리 Serum'),null);
  assert.deepEqual(titleConceptAlternatives(parseNameSearchQuery('serum without retinol')),[]);
  assert.deepEqual(titleConceptAlternatives(parseNameSearchQuery('retinol serum 350ml')),[]);
});

test('multiple concepts need independent support and cannot double-count shared words', () => {
  const query='serum with ascorbic acid and hyaluronic acid';
  const partial=match(query,'Vitamin C Serum');
  const complete=match(query,'Hyaluronic Acid Vitamin C Serum');
  assert.ok(partial.modifier_hits < partial.modifier_total);
  assert.equal(complete.modifier_hits,complete.modifier_total);
  assert.equal(complete.modifier_hits,3);
});
