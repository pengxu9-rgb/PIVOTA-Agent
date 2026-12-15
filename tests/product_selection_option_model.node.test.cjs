'use strict';

// src/selection/optionModel.js: native axes, fallback to whole titles, and the one hand-reviewed mapping. No network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeOptions } = require('../src/selection/optionModel');

function choices(product) {
  return product.variants.map(({ id, title, available = true }) => ({ id: String(id), title, available }))
}

function flat(rows) {
  return {
    axes: [{ name: 'Option', values: rows.map((r) => r.title) }],
    rows: rows.map(({ id, title }) => ({ id, values: [title] })),
  }
}

function tee() {
  return {
    options: [
      { name: 'Size', position: 2, values: ['S', 'M'] },
      { name: 'Color', position: 1, values: ['Navy', 'Ivory'] },
    ],
    variants: [
      { id: 11, title: 'Ivory / M', options: ['Ivory', 'M'], available: false },
      { id: 12, title: 'Navy / S', option1: 'Navy', option2: 'S', option3: null },
      { id: 13, title: 'Navy / M', options: ['Navy', 'M'], option1: 'Navy', option2: 'M' },
    ],
  }
}

test('apparel respects declared axis and value order, returns sold-out rows, and never creates missing combinations', () => {
  const product = tee()
  const input = choices(product).reverse()
  const original = structuredClone(product)
  const model = describeOptions(product, input)
  assert.deepEqual(model, {
    axes: [
      { name: 'Color', values: ['Navy', 'Ivory'] },
      { name: 'Size', values: ['S', 'M'] },
    ],
    rows: [
      { id: '13', values: ['Navy', 'M'] },
      { id: '12', values: ['Navy', 'S'] },
      { id: '11', values: ['Ivory', 'M'] },
    ],
  })
  assert.deepEqual(product, original)
  assert.deepEqual(input, choices(original).reverse())
})

test('electronics supports string option names and a third axis without splitting native labels', () => {
  const product = {
    options: ['Finish', 'Capacity', 'Connectivity'],
    variants: [
      {
        id: 21,
        title: 'Matte / Black / 128 GB / Wi-Fi',
        option1: 'Matte / Black',
        option2: '128 GB',
        option3: 'Wi-Fi',
      },
      { id: 22, title: 'Sky / 256 GB / Cellular', options: ['Sky', '256 GB', 'Cellular'] },
    ],
  }
  assert.deepEqual(describeOptions(product, choices(product)), {
    axes: [
      { name: 'Finish', values: ['Matte / Black', 'Sky'] },
      { name: 'Capacity', values: ['128 GB', '256 GB'] },
      { name: 'Connectivity', values: ['Wi-Fi', 'Cellular'] },
    ],
    rows: [
      { id: '21', values: ['Matte / Black', '128 GB', 'Wi-Fi'] },
      { id: '22', values: ['Sky', '256 GB', 'Cellular'] },
    ],
  })
})

test('missing structure and default options preserve the exact native title and ID', () => {
  const product = tee()
  assert.deepEqual(describeOptions({}, choices(product)), flat(choices(product)))
  const simple = { options: ['Title'], variants: [{ id: 7, title: 'Default Title', options: ['Default Title'] }] }
  assert.deepEqual(describeOptions(simple, choices(simple)), flat(choices(simple)))
})

test('inconsistent or ambiguous option metadata falls back for the entire product', () => {
  for (const mutate of [
    (p) => delete p.options,
    (p) => (p.options[0] = null),
    (p) => (p.options[0].position = 1),
    (p) => (p.options[0].position = '2'),
    (p) => (p.options[0].name = 'Ｃolor'),
    (p) => (p.options[0].values = ['S', 'Unknown']),
    (p) => (p.options[0].values = ['S', 'S']),
    (p) => (p.options[1].values = ['Navy', 'Ivory', 'Jet']),
    (p) => (p.options[0].name = 'S\u202eize'),
    (p) => (p.options[0].name = 'A'.repeat(257)),
    (p) => p.options.push('Fit', 'Length'),
    (p) => delete p.variants[1].option2,
    (p) => (p.variants[2].option2 = 'S'),
    (p) => (p.variants[2].option3 = 'unknown'),
    (p) => (p.variants[2].option4 = 'unknown'),
    (p) => (p.variants[0].options = ['Navy', 'M']),
    (p) => (p.variants[0].options = ['Ivory', '']),
    (p) => (p.variants[0].options = ['Ivory', 'M', 'unknown']),
    (p) => (p.variants[0].options = 'Ivory / M'),
    (p) => (p.variants[0].id = 13),
    (p) => (p.variants[0].id = 88),
    (p) => (p.variants[0].title = 'other'),
    (p) => p.variants.pop(),
  ]) {
    const product = tee()
    const input = choices(product)
    mutate(product)
    assert.deepEqual(describeOptions(product, input), flat(input), mutate.toString())
  }
})

test('visually indistinguishable values never form separate buttons', () => {
  const product = {
    options: ['Color', 'Size'],
    variants: [
      { id: 123, title: 'Blue / S', options: ['Blue', 'S'] },
      { id: 124, title: 'ＢLUE / M', options: ['ＢLUE', 'M'] },
    ],
  }
  assert.deepEqual(describeOptions(product, choices(product)), flat(choices(product)))
})

const host = 'kravebeauty.com'
function jelly() {
  const variants = [
    [41236841431115, 'Iced Persimmon'],
    [41236841463883, 'Guava Blush'],
    [41236841496651, 'Cherry Cola'],
    [41236841529419, 'Acai Dream'],
    [41239274782795, 'Iced Persimmon Refill'],
    [41239283400779, 'Guava Blush Refill'],
    [41239283564619, 'Cherry Cola Refill'],
    [41239284449355, 'Acai Dream Refill'],
  ].map(([id, title]) => ({ id, title, options: [title] }))
  return {
    id: 7283338051659,
    handle: 'plumptuous-lip-jelly',
    title: 'Plumptuous Lip Jelly',
    options: [{ name: 'Color', position: 1, values: variants.map(({ title }) => title) }],
    variants,
  }
}

test('the reviewed cosmetics product keeps all eight exact IDs across variant reordering and title-only projections', () => {
  const product = jelly()
  const input = choices(product)
  product.variants.reverse()
  const model = describeOptions(product, input, host)
  assert.deepEqual(model.axes, [
    { name: 'Format', values: ['Full product', 'Refill only'] },
    { name: 'Shade', values: ['Iced Persimmon', 'Guava Blush', 'Cherry Cola', 'Acai Dream'] },
  ])
  assert.deepEqual(
    model.rows.map((r) => r.id),
    input.map((c) => c.id),
  )
  assert.deepEqual(model.rows[5], { id: '41239283400779', values: ['Refill only', 'Guava Blush'] })
  delete product.options
  for (const variant of product.variants) delete variant.options
  assert.deepEqual(describeOptions(product, input, host), model)
})

test('no cosmetic grouping on other hosts, products, ID swaps, label changes, partial feeds or conflicting fields', () => {
  const product = jelly()
  for (const seller of [undefined, 'kravebeauty.com.other.example', 'example.com', 'wwwkravebeauty.com', 'shop.kravebeauty.com', 'www.www.kravebeauty.com']) {
    assert.equal(describeOptions(product, choices(product), seller).axes[0].name, 'Color')
  }
  for (const mutate of [
    (p) => (p.id += 1),
    (p) => (p.handle += '-other'),
    (p) => (p.title += ' v2'),
    (p) => (p.variants[0].id += 1),
    (p) => ([p.variants[0].id, p.variants[1].id] = [p.variants[1].id, p.variants[0].id]),
    (p) => (p.variants[0].title = p.variants[0].options[0] = p.options[0].values[0] = 'new name'),
    (p) => p.variants.pop(),
    (p) => (p.variants[3].options = ['wrong']),
  ]) {
    const copy = jelly()
    mutate(copy)
    assert.equal(describeOptions(copy, choices(copy), host).axes.length, 1, mutate.toString())
  }
})

test('the reviewed product is the same store linked with www. or in another case', () => {
  const product = jelly()
  const want = describeOptions(product, choices(product), host)
  for (const seller of ['www.kravebeauty.com', 'WWW.KraveBeauty.COM', 'KRAVEBEAUTY.COM']) {
    assert.deepEqual(describeOptions(jelly(), choices(jelly()), seller), want, seller)
  }
})
