'use strict';

// A veto only. Agreement never establishes price, stock or purchase authority.
const aliases = (...keys) => keys.flatMap(k => [k, k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())]);
const selectedKeys = aliases('variant_id', 'selected_variant_id', 'source_variant_id', 'attached_variant_id',
  'matched_shopify_variant_id', 'shopify_variant_id', 'pinned_variant_id');
const facts = aliases('price_variant_id', 'stock_variant_id', 'inventory_variant_id', 'option_variant_id',
  'availability_variant_id', 'price_source_variant_id', 'stock_source_variant_id', 'offer_variant_id');
const nested = aliases('selected_variant', 'selected_option', 'catalog_list_price', 'live_read', 'commerce_facts_v1',
  'product_payload', 'seed_data', 'external_seed', 'display_snapshot', 'product_data').concat(['price', 'pricing', 'current', 'inventory', 'availability',
    'stock', 'option', 'offer', 'variant', 'snapshot', 'attributes', 'metadata']);
const proofGroups = [
  aliases('price_variant_id', 'price_source_variant_id'),
  aliases('stock_variant_id', 'stock_source_variant_id', 'inventory_variant_id', 'availability_variant_id'),
  aliases('option_variant_id'),
];
const parentPrices = aliases('min_price', 'price_min', 'minimum_price', 'parent_min_price', 'price_range');
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const clean = s => typeof s === 'string' && s.length <= 384 ? s.normalize('NFKC').trim().toLowerCase() : '';
function id(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  if (typeof value !== 'string' || value.length > 512) return '';
  const gid = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d*)(?:\?[^#\s]*)?$/.exec(value);
  return gid ? gid[1] : /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value) && value !== '0' ? value : '';
}
// A displayed storefront, redirect or checkout link can disagree even
// when the primary URL is correct. Bind all such selectors on the raw
// observation, including the URLs dropped during option projection.
const urlKeys = aliases('product_url', 'canonical_url', 'pivota_canonical_url', 'source_url', 'destination_url',
  'merchant_canonical_url', 'external_redirect_url', 'variant_url', 'storefront_url', 'online_store_url',
  'external_url', 'external_canonical_url', 'external_destination_url', 'redirect_url', 'pivota_url',
  'listing_url', 'checkout_url', 'continue_url', 'cart_url', 'hosted_url')
  .flatMap(k => k.endsWith('Url') ? [k, k.slice(0, -3) + 'URL'] : [k]).concat('url');
const groups = ['variants', 'offers', 'catalog_variants', 'catalogVariants'];
function conflictingVariantFacts(row, expectedId) {
  if (!record(row)) return true;
  const bound = expectedId != null;
  let selected = bound ? id(expectedId) : '';
  if (bound && !selected) return true;
  const references = [];
  const entries = [row];
  function bind(value) {
    const token = id(value);
    if (!token || (selected && selected !== token)) return false;
    selected = token;
    return true;
  }
  for (const item of entries) {
    for (const key of selectedKeys) if (item[key] != null && !bind(item[key])) return true;
    for (const key of facts) if (Object.hasOwn(item, key)) references.push(id(item[key]));
    for (const key of urlKeys) {
      const url = item[key];
      if (url == null) continue;
      if (typeof url !== 'string' || url.length > 4096) return true;
      if (!url.includes('?')) continue;
      let params;
      try { params = new URL(url, 'https://variant.invalid').searchParams; }
      catch { return true; }
      let pinned = false;
      for (const [name, value] of params) {
        const field = name.trim().toLowerCase();
        if (field === 'selling_plan') return true;
        if (field !== 'variant' && field !== 'variant_id' && field !== 'variantid') continue;
        if (pinned || !bind(value)) return true;
        pinned = true;
      }
    }
    for (const key of nested) {
      const child = item[key];
      if (!record(child)) continue;
      if (entries.length >= 32) return true;
      if (['variant', 'selected_variant', 'selectedVariant'].includes(key) && child.id != null && !bind(child.id)) return true;
      entries.push(child);
    }
    if (item.price_is_minimum || item.is_min_price || item.isMinPrice ||
        ['parent', 'min', 'min_price', 'parent_min_price', 'sibling', 'price_range'].includes(clean(item.price_source ?? item.priceSource))) return true;
  }
  if (references.some(ref => !ref || ref !== selected)) return true;
  // A flattened card assembled from separate facts must bind all three
  // to the same selection. Native SKU rows already carry a trusted key.
  if (!bound && references.length && proofGroups.some(keys =>
    !entries.some(item => keys.some(k => id(item[k]) === selected)))) return true;
  // The primary SQL reader can supply an independent SKU-bound price.
  // A bare card cannot substitute an aggregate for an option.
  if (selected && !bound && entries.some(x => parentPrices.some(k => x[k] != null)) &&
      !entries.some(x => id(x.price_variant_id ?? x.priceVariantId) === selected)) return true;
  if (!selected) return false;
  for (const group of groups) {
    const options = row[group];
    if (options == null) continue;
    if (!Array.isArray(options) || options.length > 100) return true;
    if (!options.length) continue;
    const matches = options.filter(v => record(v) &&
      (selectedKeys.some(k => id(v[k]) === selected) || (group === 'variants' && id(v.id) === selected)));
    // Bare hold annotations are checked by the eligibility guard. They
    // cannot supply identity, price or inventory for a selected SKU.
    if (group === 'offers' && !matches.length && options.every(o => record(o) &&
        Object.keys(o).every(k => k === 'serving_eligible' || k === 'servingEligible'))) continue;
    if (matches.length !== 1) return true;
    const choice = matches[0];
    if (group === 'variants' && choice.id != null && id(choice.id) !== selected) return true;
    if (groups.some(k => choice[k] != null) || conflictingVariantFacts(choice, selected)) return true;
    if (!bound && typeof row.price === 'number' && choice.price != null &&
        (typeof choice.price !== 'number' || row.price !== choice.price)) return true;
  }
  return false;
}

const sizes = /(\d+(?:\.\d+)?)\s*[-‐‑]?\s*(inches|inch|in\b|["″]|英寸|英吋|吋|インチ|인치|cm\b|厘米|センチ|센티|mm\b|ml\b|毫升|ミリリットル|밀리리터|kg\b|g\b|oz\b)/gu;
const packs = /(\d+)\s*[-‐‑]?\s*(?:packs?\b|pcs?\b|pieces?\b|count\b|ct\b|件装|件裝|個入|个装|個裝|枚入|パック|개입|개짜리|개\s*세트|팩)/gu;
const plugs = /(?:\btype\s*[-‐‑]?\s*([a-o])\b|([a-o])\s*(?:型|タイプ|타입))/giu;
const sizeKey = ([, value, unit]) => Number(value) + (/^(?:in|["″]|英寸|英吋|吋|インチ|인치)/u.test(unit) ? 'in'
  : /^(?:cm|厘米|センチ|센티)/u.test(unit) ? 'cm' : /^(?:ml|毫升|ミリリットル|밀리리터)/u.test(unit) ? 'ml' : unit);
const plugKey = m => (m[1] || m[2]).toLowerCase();
const codes = (s, pattern, key) => Array.from(s.matchAll(pattern), key);
const requested = aliases('requested_brand', 'brand_filter');
const brands = aliases('brand_name', 'manufacturer_brand').concat('brand');
const packKeys = aliases('pack_count', 'pack_size', 'units_per_pack', 'number_in_pack', 'unit_count');
const plugKeys = aliases('plug_type', 'plug_standard', 'plug_compatibility', 'socket_type');
const dimensions = aliases('item_size', 'variant_size', 'carry_on_size').concat(['size', 'capacity']);
function conflictingRequestFacts(query, row, { checkTitle = true } = {}) {
  if (!record(row)) return true;
  const text = clean(query);
  if (!text) return true;
  const measure = codes(text, sizes, sizeKey);
  const count = codes(text, packs, m => Number(m[1]));
  const packOf = /\bpack\s+of\s+(\d+)\b/u.exec(text);
  if (packOf) count.push(Number(packOf[1]));
  const plug = codes(text, plugs, plugKey);
  const specified = requested.map(k => clean(row[k])).filter(Boolean);
  // A brand followed by a model code can contradict a literal title.
  // An ordinary descriptive query need not name the seller's brand.
  const model = /^([\p{L}][\p{L}\p{M}.&-]+)\s+(?=(?:[a-z]{1,5}\d{2,}[a-z0-9-]*|\d{3,})(?:\s|$))/iu.exec(text);
  const declared = new Set(brands.map(k => clean(row[k])).filter(Boolean));
  const rows = [row];
  for (const part of rows) {
    for (const k of brands) {
      const brand = clean(part[k]);
      if (brand) declared.add(brand);
      if (declared.size > 1) return true;
      if (brand && (specified.some(b => b !== brand) ||
          (model && model[1] !== brand && !text.startsWith(brand + ' ')))) return true;
    }
    if (count.length && packKeys.some(k => part[k] != null &&
        (!/^\d+$/.test(String(part[k])) || !count.includes(Number(part[k]))))) return true;
    if (plug.length && plugKeys.some(k => part[k] != null &&
        !plug.includes(clean(part[k]).replace(/^type\s*[-‐‑]?\s*/u, '').replace(/\s*(?:型|タイプ|타입)$/u, '')))) return true;
    for (const key of ['title', 'variant_title', 'variantTitle', ...dimensions]) {
      if (!checkTitle && key === 'title') continue;
      const label = clean(part[key]);
      if (!label) continue;
      const found = codes(label, sizes, sizeKey);
      if (measure.length && (found.some(s => !measure.includes(s)) ||
          (dimensions.includes(key) && key !== 'capacity' && !found.length && !text.includes(label)))) return true;
      if (count.length && codes(label, packs, m => Number(m[1])).some(n => !count.includes(n))) return true;
      if (plug.length && codes(label, plugs, plugKey).some(v => !plug.includes(v))) return true;
    }
    for (const key of ['attributes', 'selected_variant', 'selectedVariant', 'product_payload', 'productPayload', 'metadata']) {
      if (!record(part[key])) continue;
      if (rows.length >= 16) return true;
      rows.push(part[key]);
    }
  }
  return false;
}

module.exports = { conflictingVariantFacts, conflictingRequestFacts };
