'use strict';

// Variant option model for the product-selection page. Ported unchanged in behaviour from the selector prototype
// (integrations/product-selection/option-model.mjs).

// Presentation only. The normalized choice ID remains the only purchasing key.
const label = (s) => (typeof s === 'string' && s.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(s) ? s.trim() : '')
const key = (s) => s.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase()
const unique = (labels) => labels.every(Boolean) && new Set(labels.map(key)).size === labels.length

function tuple(variant, count) {
  const numbered = [variant.option1, variant.option2, variant.option3]
  if (variant.option4 != null || numbered.slice(count).some((v) => v != null)) return
  const fields = numbered.slice(0, count).map(label)
  if (variant.options === undefined) return fields.every(Boolean) ? fields : undefined
  if (!Array.isArray(variant.options) || variant.options.length !== count) return
  const values = Array.from(variant.options, label)
  if (!values.every(Boolean)) return
  if (numbered.some((v) => v != null) && fields.some((v, i) => v !== values[i])) return
  return values
}

function nativeModel(options, variants, choices) {
  if (!Array.isArray(options) || !options.length || options.length > 3) return
  const names = Array(options.length).fill('')
  const declared = []
  for (const [index, option] of options.entries()) {
    const simple = typeof option === 'string'
    const position = simple || option?.position === undefined ? index + 1 : option.position
    if (!Number.isInteger(position) || position < 1 || position > options.length || names[position - 1]) return
    names[position - 1] = label(simple ? option : option?.name)
    if (!names[position - 1]) return
    if (!simple && option.values !== undefined) {
      if (!Array.isArray(option.values) || option.values.length > choices.length) return
      const values = Array.from(option.values, label)
      if (!unique(values)) return
      declared[position - 1] = values
    }
  }
  if (!unique(names)) return

  const seen = new Set()
  const columns = names.map(() => new Set())
  const rows = []
  for (const { id, title } of choices) {
    const values = tuple(variants.get(id), names.length)
    // Never guess a split from a title. Use the title as a cross-check on the supplied fields.
    if (!values || values.join(' / ') !== title) return
    const signature = JSON.stringify(values)
    if (seen.has(signature)) return
    seen.add(signature)
    values.forEach((value, i) => columns[i].add(value))
    rows.push({ id, values })
  }
  const axes = []
  for (const [i, name] of names.entries()) {
    const observed = columns[i]
    const values = declared[i] ?? [...observed]
    if (values.length !== observed.size || !unique(values) || !values.every((v) => observed.has(v))) return
    axes.push({ name, values })
  }
  return { axes, rows }
}

// Reviewed for this exact product and seller only. Each entry pins both native IDs to a shade.
const lipJelly = [
  ['Iced Persimmon', '41236841431115', '41239274782795'],
  ['Guava Blush', '41236841463883', '41239283400779'],
  ['Cherry Cola', '41236841496651', '41239283564619'],
  ['Acai Dream', '41236841529419', '41239284449355'],
]

// The store's host as a buyer may link it: case and a leading www. do not make it another store.
const bareHost = (hostname) => String(hostname || '').toLowerCase().replace(/^www\./, '')

function reviewedModel(product, choices, hostname, native) {
  if (
    bareHost(hostname) !== 'kravebeauty.com' ||
    product.id !== 7283338051659 ||
    product.handle !== 'plumptuous-lip-jelly' ||
    product.title !== 'Plumptuous Lip Jelly' ||
    choices.length !== lipJelly.length * 2
  )
    return
  // The staging projection may only have titles. Supplied structured data must agree too.
  if (product.options !== undefined) {
    if (native?.axes.length !== 1 || native.axes[0].name !== 'Color') return
  } else if (
    product.variants.some(
      (v) =>
        v.options !== undefined || [v.option1, v.option2, v.option3, v.option4].some((value) => value != null),
    )
  )
    return
  const formats = ['Full product', 'Refill only']
  const rows = []
  for (const { id, title } of choices) {
    const shade = lipJelly.find(([, full, refill]) => id === full || id === refill)
    if (!shade) return
    const isRefill = id === shade[2]
    if (title !== shade[0] + (isRefill ? ' Refill' : '')) return
    rows.push({ id, values: [isRefill ? formats[1] : formats[0], shade[0]] })
  }
  return {
    axes: [
      { name: 'Format', values: formats },
      { name: 'Shade', values: lipJelly.map(([name]) => name) },
    ],
    rows,
  }
}

// choices must be the validated output of optionsFromProduct. Keep unavailable variants in the
// model so the buyer can distinguish a sold-out combination from a nonexistent combination.
function describeOptions(product, choices, hostname) {
  const fallback = () => ({
    axes: [{ name: 'Option', values: choices.map((c) => c.title) }],
    rows: choices.map(({ id, title }) => ({ id, values: [title] })),
  })
  if (!Array.isArray(product?.variants) || !choices.length || product.variants.length !== choices.length)
    return fallback()
  if (choices.length === 1 && choices[0].title === 'Default Title') return fallback()
  const variants = new Map()
  for (const variant of product.variants) {
    if (!Number.isSafeInteger(variant?.id) || variant.id < 1) return fallback()
    variants.set(String(variant.id), variant)
  }
  if (
    variants.size !== choices.length ||
    new Set(choices.map((c) => c.id)).size !== choices.length ||
    choices.some((c) => label(variants.get(c.id)?.title) !== c.title)
  ) {
    return fallback()
  }
  const native = nativeModel(product?.options, variants, choices)
  return reviewedModel(product, choices, hostname, native) ?? native ?? fallback()
}

module.exports = { describeOptions };
