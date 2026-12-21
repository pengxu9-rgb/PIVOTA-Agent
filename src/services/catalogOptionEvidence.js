'use strict';

// Compare a single seller's product within one observed response. Never
// combine option values from different rows. A witness names a matching
// sibling, while a choice additionally requires coherent, unique evidence.
const clean = s => typeof s === 'string' && s.length <= 512 && !/[\p{C}<>]/u.test(s)
  ? s.normalize('NFC').toLowerCase().trim().replace(/\s+/gu, ' ') : '';
const role = s => clean(s).replace(/\bcolour\b/g, 'color');
const sizeRole = /^(?:(?:shoe|apparel|ring|clothing|us|eu|uk) )?size$/;
const sizes = new Map([
  ['s', 'small'], ['m', 'medium'], ['l', 'large'], ['xs', 'x-small'], ['xl', 'x-large'],
  ['xxs', 'xx-small'], ['xxl', 'xx-large'],
]);
const aliases = new Map([...sizes, ...Array.from(sizes, ([a,b]) => [b,a])]);
const amount = /^(\d+(?:\.\d+)?)\s*(ml|l|g|kg|fl\.?\s*oz\.?|oz\.?|lb|cm|mm)$/;
const measure = text => {
  const m = amount.exec(text);
  return m && [m[1], m[2].replace(/[. ]/g, '')];
};
const measuredRole = /^(?:size|volume|weight|capacity|amount)$/;
const nonMerchandise = /\b(?:deposit|subscription|warranty|insurance|protection plan|selling plan|recurring payment)\b/;
function measurePair(value) {
  const parts = value.split(/\s*\/\s*/).map(measure);
  if (parts.length === 1) return parts[0] ? parts : [];
  if (parts.length !== 2 || !parts.every(Boolean)) return [];
  // Only pairs explicitly printed as alternative units of a single dimension.
  const pair = parts.map(([, unit]) => unit).sort().join('/');
  return ['floz/ml','ml/oz','g/oz','kg/lb','l/ml','g/kg','cm/mm'].includes(pair) ? parts : [];
}
const code = /#\d+[\p{L}\p{N}]*/gu;

function optionsOf(v) {
  let raw = v?.variant_attributes?.selected_options ?? v?.selected_options ?? v?.options;
  // Native standard products and external seeds both expose a mapping.
  if (raw && raw === v.options && typeof raw === 'object' && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    if (keys.length > 8) return [];
    raw = keys.map(name => ({ name, value: raw[name] }));
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > 8) return [];
  return raw.map(o => ({
    name: role(o?.name),
    value: o?.label != null && o?.value != null && clean(o.label) !== clean(o.value)
      ? '' : clean(o?.value ?? o?.label),
  }));
}

function forms({ name, value }) {
  const choices = [value];
  if (sizeRole.test(name) && aliases.has(value)) choices.push(aliases.get(value));
  if (/^(?:shade|color)$/.test(name)) {
    // Only move a single literal code. Never drop a shade word or pad digits.
    const m = /^([^#]+) (#\d+)$/.exec(value);
    if (m) choices.push(m[2] + ' ' + m[1]);
    const first = /^(#\d+) ([^#]+)$/.exec(value);
    if (first) choices.push(first[2] + ' ' + first[1]);
  }
  if (measuredRole.test(name)) {
    for (const [n,unit] of measurePair(value)) {
      choices.push(n + unit, n + ' ' + unit);
      if (unit === 'floz') choices.push(n + ' fl oz');
    }
  }
  return new Set(choices.filter(Boolean));
}

// Consume full option values in buyer order. An overlapping parse cannot
// establish uniqueness. At most eight axes and a bounded set of spellings.
function consume(text, values) {
  const unused = values.slice();
  let alias = false;
  while (text) {
    const hits = [];
    for (const o of unused) {
      for (const word of forms(o)) {
        if (text === word || text.startsWith(word + ' ')) hits.push({ o, word });
      }
    }
    if (hits.length !== 1) return { rest: text, overlap: hits.length > 1, used: values.length - unused.length };
    const { o, word } = hits[0];
    unused.splice(unused.indexOf(o), 1);
    if (sizeRole.test(o.name) && aliases.get(o.value) === word) alias = true;
    text = text.slice(word.length).trimStart();
  }
  return { rest: '', full: !unused.length, alias };
}

function ambiguousValue(text, option) {
  const value = option.value;
  const asked = /^#(\d+)$/.exec(text);
  const printed = /^#(\d+)(?: |$)/.exec(value);
  if (asked && printed && asked[1] !== printed[1] &&
      asked[1].replace(/^0+/, '') === printed[1].replace(/^0+/, '')) return true;
  const a = measure(text);
  if (a && measuredRole.test(option.name) && value.split(/\s*\/\s*/).map(measure).some(b =>
      b && Number(a[0]) === Number(b[0]) && [a[1], b[1]].sort().join('/') === 'floz/oz')) return true;
  if (!sizeRole.test(option.name)) return false;
  const head = value.split(' ')[0];
  return value !== head && aliases.has(head) && (text === head || text === aliases.get(head));
}

function request(query, product) {
  const q = clean(query), name = clean(product.title), maker = clean(product.brand);
  if (!name || !q || /\b(?:not|without|excluding|exclude|except)\b|(?:^|\s)-\S/u.test(q)) return null;
  const bases = [name];
  if (maker) bases.push(maker + ' ' + name);
  if (bases.includes(q)) return { whole: true, name };
  const matches = bases.filter(base => q.startsWith(base + ' '));
  // An explicit role can disambiguate a word otherwise embedded in a
  // product name. Require the exact base with just that phrase removed.
  for (const [axis, pattern] of [
    ['color', /^(.*?) in (?:the )?colou?r (.+)$/], ['finish', /^(.*?) with (?:a )?(.+) finish$/],
    ['material', /^(.*?) made of (.+)$/], ['fabric', /^(.*?) upholstered in (.+)$/],
    ['frame color', /^(.*?) with (.+) frames$/], ['scent', /^(.*?) with (?:a )?(.+) scent$/],
  ]) {
    const match = pattern.exec(q);
    if (!match) continue;
    const [,base,value] = match;
    if (bases.some(b => b === base || (' ' + b + ' ').replace(' ' + value + ' ', ' ').trim() === base)) {
      return { text: value, name, axis };
    }
  }
  if (matches.length !== 1) return null;
  return { text: q.slice(matches[0].length + 1).replace(/^• /u, ''), name };
}

const unknown = () => ({ status: 'unknown', witnesses: [], choice: null });
const absent = () => ({ status: 'not_requested', witnesses: [], choice: null });

function assess(query, product) {
  const req = request(query, product);
  const variants = product.variants;
  if (!req || !Array.isArray(variants) || !variants.length || variants.length > 100) return null;
  const ids = variants.map(v => v?.variant_id ?? v?.id).filter(id => id != null).map(String);
  if (new Set(ids).size !== ids.length) return unknown();
  if (product.coherent === false) return unknown();
  const rows = variants.map(optionsOf);
  const codes = req.name.match(code) || [];
  if (req.whole) {
    if (!codes.length || (codes.length === 1 && clean(product.model) === codes[0])) return absent();
    // A numbered product can be a model, a color, or a name. No product
    // category dictionary. A conflicting or untyped qualifier stays open.
    const competing = rows.flat().filter(o => /(?:^| )(?:color|shade|material|finish|fabric|scent)$/.test(o.name));
    if (competing.length && !competing.some(o => o.value && (
      o.value.split(' ').includes(codes[0]) || (' ' + req.name + ' ').includes(' ' + o.value + ' ')
    ))) return unknown();
    return absent();
  }
  const text = req.text;
  if (codes.length > 1 || /\b(?:or|either)\b/.test(text)) return unknown();
  const declared = product.options;
  if (Array.isArray(declared) && declared.length > 8) return unknown();
  const schema = declared === undefined ? rows.flat().map(o => o.name) :
    Array.isArray(declared) ? declared.map(o => role(o?.name ?? o)) : [];
  const axes = new Set(schema);
  if (schema.some(s => nonMerchandise.test(s)) ||
      rows.some(row => row.some(o => nonMerchandise.test(o.name) || nonMerchandise.test(o.value) ||
        (measuredRole.test(o.name) && o.value.includes('/') &&
          o.value.split('/').every(p => measure(p.trim())) && !measurePair(o.value).length)))) return unknown();
  const incomplete = product.complete === false || product.variants_page_info?.has_next_page || product.variants_page_info?.next_cursor ||
    (product.variant_count != null && product.variant_count !== variants.length);
  let uncertain = !!incomplete || !axes.size || axes.has('') ||
    (declared !== undefined && axes.size !== schema.length);
  const witnesses = [];
  let full = false, alias = false, possible = false;
  for (const [i, values] of rows.entries()) {
    const names = new Set(values.map(o => o.name));
    if (!values.length || names.size !== values.length || values.some(o => !o.value || !o.name ||
        /^(?:unknown|(?:merchant )?custom(?: field)?|option ?\d+)$/.test(o.name))) {
      uncertain = true;
      const raw = clean(variants[i]?.variant_attributes?.title ?? variants[i]?.title);
      if (raw !== text && raw.split(/\s*[/|]\s*/).includes(text)) possible = true;
      continue;
    }
    const missing = names.size !== axes.size || values.some(o => !axes.has(o.name));
    if (missing) uncertain = true;
    if (req.axis && !names.has(req.axis)) { possible = true; continue; }
    const hit = consume(text, req.axis ? values.filter(o => o.name === req.axis) : values);
    if (hit.rest) {
      if (hit.overlap || (hit.used && (missing || (!values.some(o => sizeRole.test(o.name)) && aliases.has(hit.rest)))) ||
          values.some(o => ambiguousValue(hit.rest, o))) possible = true;
      continue;
    }
    full = hit.full && !missing && (!req.axis || values.length === 1);
    alias = hit.alias;
    witnesses.push(variants[i]);
  }
  if (!witnesses.length) {
    const untyped = !rows.some(r => r.length) && !/^#\d/u.test(text);
    const modifier = /^(?:reviews?\b|under |over |below |above |less than |up to |for |with |[$£€])/u.test(text);
    return possible || incomplete || untyped || modifier ? unknown() : { status: 'contradicted', witnesses, choice: null };
  }
  const requiresSchema = alias && declared === undefined && variants.length === 1;
  const unique = full && !uncertain && !possible && !requiresSchema && witnesses.length === 1;
  return { status: 'supported', witnesses, choice: unique ? witnesses[0] : null };
}

// Count the provider's declared siblings, never the surviving search hits.
// A supplied cursor, malformed page or mixed snapshot vetoes a matching count.
// A first-page Storefront connection has its own validated end marker.
function coverage(product, { firstPageEnded = false, native = false } = {}) {
  const rows = product?.variants;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) return 'partial';
  const page = product.variants_page_info;
  const count = product.variant_count;
  if (product.variants_incomplete || product.complete === false || product.coherent === false ||
      (count !== undefined && count !== rows.length) ||
      (page !== undefined && (!page || typeof page !== 'object' || Array.isArray(page) ||
        page.has_next_page !== false || page.next_cursor != null || page.previous_cursor != null ||
        page.has_previous_page !== false))) return 'partial';
  const snapshot = product.snapshot_id;
  const token = s => typeof s === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(s);
  const tagged = rows.some(v => v?.snapshot_id !== undefined);
  if ((snapshot !== undefined && !token(snapshot)) ||
      (tagged && (!token(snapshot) || rows.some(v => v?.snapshot_id !== snapshot)))) return 'partial';
  if (native) {
    // Stored results can combine observations. A product timestamp or the
    // time the response was served does not establish sibling provenance.
    const productId = product.product_id ?? product.id;
    if (!tagged || !token(snapshot) || !(token(productId) ||
        (typeof productId === 'string' && /^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/.test(productId)))) return 'unknown';
    const ids = rows.map(v => v?.variant_id ?? v?.id);
    if (!ids.every(id => token(id) || (typeof id === 'string' && /^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/.test(id))) ||
        new Set(ids).size !== rows.length ||
        rows.some(v => (v.id != null && v.variant_id != null && v.id !== v.variant_id &&
          !(product.source === 'external_seed' && v.id === productId + ':' + v.variant_id)) ||
          (v.product_id != null && v.product_id !== (product.product_id ?? product.id)) ||
          (v.merchant_id != null && v.merchant_id !== product.merchant_id))) return 'partial';
  }
  return firstPageEnded || count === rows.length || page?.has_previous_page === false ? 'complete' : 'unknown';
}

function hasOptionRequest(query, product) {
  return Boolean(request(query, product)?.text);
}

// This is a display-only check for a sole observed listing. A shade
// number and its name may be printed on separate axes. Neither axis
// alone authorizes choosing a variant.
function listingSupports(query, product, variant) {
  const req = request(query, product);
  if (!req?.text) return false;
  const values = optionsOf(variant);
  if (!values.length || values.some(o => !o.name || !o.value ||
      nonMerchandise.test(o.name) || nonMerchandise.test(o.value))) return false;
  const options = values.map(o => {
    if (o.name === 'number' && /^\d+$/.test(o.value)) return { ...o, value: '#' + o.value };
    return o;
  });
  const printedSize = value => value.replace(/\s*\/\s*/g, ' ')
    .replace(/^(extra ){1,3}(large|small)$/, (s, _, base) => 'x'.repeat(s.split(' ').length - 1) + base[0])
    .replace(/^(x{1,3})-(large|small)$/, (_, prefix, base) => prefix + base[0])
    .replace(/^(youth|petite|tall) (large|small|medium)$/, (_, group, size) => group + ' ' + size[0]);
  if (options.some(o => forms(o).has(req.text) ||
      (sizeRole.test(o.name) && printedSize(o.value) === printedSize(req.text)))) return true;
  return !consume(req.text, options).rest || options.some(o =>
    /^(?:shade|color)$/.test(o.name) && [...forms(o)].some(value =>
      req.text.startsWith(value + ' ') && !consume(req.text.slice(value.length + 1), options.filter(x => x !== o)).rest));
}

module.exports = { assess, coverage, hasOptionRequest, listingSupports };
