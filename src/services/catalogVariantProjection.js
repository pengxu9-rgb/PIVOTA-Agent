'use strict';

const { coverage, listedOptions, namedOption } = require('./catalogOptionEvidence');
const { createHash } = require('node:crypto');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const label = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 128 &&
  !/[\p{C}<>@]|:\/\//u.test(s);

// The canonical query authorizes one offer. Never unpack additional SKUs,
// prices, stock, merchant URLs or raw platform metadata from its payload.
function canonicalListing(row, payload, currency) {
  const meta = payload?.platform_metadata;
  const id = row?.source_variant_id;
  if (!meta || !digest(meta.snapshot_id) || !row?.offer_id || !currency || payload.currency !== currency ||
      !row.merchant_id || row.merchant_id !== payload.merchant_id || row.platform !== payload.platform ||
      !row.source_product_id || payload.id !== row.source_product_id ||
      (payload.product_id != null && payload.product_id !== payload.id) ||
      !Array.isArray(payload.variants) || payload.variants.length !== 1 ||
      !id || id === payload.id || id === row.product_key || /(?:^|-)default$/i.test(id)) return {};
  const v = payload.variants[0];
  if (!v || v.id !== id || v.variant_id !== id || v.platform_metadata?.snapshot_id !== meta.snapshot_id ||
      v.available === false || v.url_source || v.suppressed_at || v.excluded_by_admission_id ||
      v.serving_eligible === false || (v.product_id != null && v.product_id !== payload.id) ||
      (v.merchant_id != null && v.merchant_id !== row.merchant_id) ||
      !v.options || typeof v.options !== 'object' || Array.isArray(v.options)) return {};
  const pairs = Object.entries(v.options);
  if (!pairs.length || pairs.length > 8 || !pairs.every(([k,x]) => label(k) && label(x)) ||
      new Set(pairs.map(([k]) => k.trim().toLowerCase())).size !== pairs.length) return {};
  const variants = [{ variant_id: id, snapshot_id: meta.snapshot_id, options: v.options }];
  if (coverage({ ...meta, product_id: payload.id, variants }, { native: true }) !== 'complete') return {};
  const snapshot_id = createHash('sha256').update(JSON.stringify([
    row.product_key, row.merchant_id, id, currency, meta.snapshot_id, pairs,
  ])).digest('hex');
  return { variant_count: 1, snapshot_id, variants: [{ variant_id: id, snapshot_id, options: { ...v.options } }] };
}

// Recheck membership after the wire cap. The plural variants_count is
// display metadata and never establishes an independently reported count.
function retainCoverage(original, projected) {
  if (!original || !projected || !Array.isArray(original.variants)) return;
  if (original.variants_incomplete || original.variants.length !== projected.variants?.length) {
    projected.variants_incomplete = true;
    return;
  }
  if (!digest(original.snapshot_id) || coverage(original, { native: true }) !== 'complete') return;
  const variants = projected.variants.map((v,i) => {
    const raw = original.variants[i];
    const selected = raw.variant_attributes?.selected_options;
    if ((v.variant_id ?? v.id) !== (raw.variant_id ?? raw.id)) return null;
    if (selected != null) {
      if (!Array.isArray(selected) || !selected.length || selected.length > 8 ||
          !selected.every(pair => label(pair?.name) && label(pair?.value)) ||
          v.options != null || v.selected_options != null) return null;
      return { ...v, selected_options: selected.map(({ name, value }) => ({ name, value })), snapshot_id: original.snapshot_id };
    }
    if (!v.options && !v.selected_options && original.variants.length !== 1) return null;
    return { ...v, snapshot_id: original.snapshot_id };
  });
  if (variants.some(v => !v)) return;
  projected.variants = variants;
  projected.snapshot_id = original.snapshot_id;
  projected.variant_count = original.variant_count ?? variants.length;
}

// Name each kept row's options from the shop's own list. For display: it adds
// no count and no snapshot, so it never looks like proof of the siblings.
function retainListedOptions(original, projected) {
  if (!Array.isArray(projected?.variants)) return;
  const listed = listedOptions(original);
  if (!listed || !listed.options.every(o => label(o.name)) ||
      !listed.variants.every(v => v.selected_options.every(o => label(o.value)))) return;
  const named = new Map(listed.variants.map(v => [v.row.variant_id ?? v.row.id, v.selected_options]));
  projected.variants = projected.variants.map(v => {
    const selected_options = named.get(v?.variant_id ?? v?.id);
    return !selected_options || v.options != null || v.selected_options != null ? v : { ...v, selected_options };
  });
}

// The first `max` items, but never without the one the buyer named: it takes
// the last place, so the first item (the card's default) never changes.
function keepNamed(items, max, named) {
  const kept = items.slice(0, max);
  if (!named || max < 2 || kept.includes(named) || !items.includes(named)) return kept;
  return [...kept.slice(0, max - 1), named];
}

// What a capped card keeps of a product's variants and offers.
function cappedVariants(query, product, maxVariants, maxOffers) {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  const offers = Array.isArray(product?.offers) ? product.offers : [];
  const named = variants.length > maxVariants || offers.length > maxOffers ? namedOption(query, product) : null;
  const id = named && (named.variant_id ?? named.id);
  const own = id == null ? [] : offers.filter(o => o?.variant_id === id);
  return {
    variants: keepNamed(variants, maxVariants, named),
    offers: keepNamed(offers, maxOffers, own.length === 1 ? own[0] : null),
  };
}

module.exports = { canonicalListing, retainCoverage, retainListedOptions, cappedVariants };
