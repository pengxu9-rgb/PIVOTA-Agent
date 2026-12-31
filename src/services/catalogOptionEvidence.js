'use strict';

// Compare a single seller's product within one observed response. Never
// combine option values from different rows. A witness names a matching
// sibling, while a choice additionally requires coherent, unique evidence.
const clean = s => typeof s === 'string' && s.length <= 512 && !/[\p{C}<>]/u.test(s)
  ? s.normalize('NFC').toLowerCase().trim().replace(/\s+/gu, ' ') : '';
const role = s => clean(s).replace(/\bcolour\b/g, 'color');
const unnamedAxes = /^(?:unknown|(?:merchant )?custom(?: field)?|option ?\d+)$/;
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

function assess(query, product, limit = 100) {
  const req = request(query, product);
  const variants = product.variants;
  if (!req || !Array.isArray(variants) || !variants.length || variants.length > limit) return null;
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
        unnamedAxes.test(o.name))) {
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

const MAX_LISTED = 250;
// The provider's own list of an option's values, when it supplied one.
function declaredValues(product) {
  if (!Array.isArray(product?.options) || product.options.length > 8) return [];
  return product.options.flatMap(o => Array.isArray(o?.values)
    ? [{ name: role(o.name), values: o.values.slice(0, MAX_LISTED).map(v => clean(v?.label ?? v)).filter(Boolean) }] : []);
}

// The same list for the two display checks. A list too large to read quickly
// is left out, as if the provider had sent none.
function shownLists(product) {
  if (!Array.isArray(product?.options) || product.options.length > 8) return [];
  let size = 0;
  for (const o of product.options) {
    if (Array.isArray(o?.values)) for (const v of o.values.slice(0, MAX_LISTED)) size += String(v?.label ?? v ?? '').length;
  }
  return size > 50000 ? [] : declaredValues(product);
}

// Enough to call one row the buyer's option. A dropped axis such as Fit is
// invisible unless the source names its options, and a listed value found on
// no row proves that siblings are missing. Otherwise the row is only observed.
function confirmable(product) {
  if (!Array.isArray(product?.options) || !product.options.length || !Array.isArray(product.variants)) return false;
  const rows = product.variants.map(optionsOf);
  return declaredValues(product).every(({ name, values }) =>
    values.every(value => rows.some(row => row.some(o => o.name === name && o.value === value))));
}

// Read `listed_options` from native search (backend services/seed_option_evidence.py):
// every option the shop names, every value it lists, and each served row's own values.
// Null unless the block is well formed and covers exactly the rows it arrived with.
const MAX_COMBINATIONS = 1000;
function listedOptions(product) {
  const block = product?.listed_options;
  const rows = product?.variants;
  if (!block || typeof block !== 'object' || !Array.isArray(block.options) || !Array.isArray(rows) ||
      !block.options.length || block.options.length > 3 || !rows.length || rows.length > 100 ||
      !block.variants || typeof block.variants !== 'object' || Array.isArray(block.variants) ||
      Object.keys(block.variants).length !== rows.length) return null;
  const options = block.options.map(o => ({ name: o?.name, values: o?.values }));
  if (!options.every(o => clean(o.name) && Array.isArray(o.values) && o.values.length > 0 && o.values.length <= 100 &&
      o.values.every(clean)) || new Set(options.map(o => role(o.name))).size !== options.length) return null;
  const variants = [];
  for (const row of rows) {
    // Every row needs its own id, and the list its own entry for it.
    const id = row && typeof row === 'object' ? row.variant_id ?? row.id : null;
    if (!(typeof id === 'string' && id) && !Number.isSafeInteger(id)) return null;
    const values = Object.hasOwn(block.variants, String(id)) ? block.variants[String(id)] : null;
    if (!Array.isArray(values) || values.length !== options.length ||
        !values.every((value, i) => options[i].values.includes(value))) return null;
    // The row may carry an option of its own. It must be one of these.
    if (optionsOf(row).some(o => !values.some(value => clean(value) === o.value))) return null;
    variants.push({ row, selected_options: options.map((o, i) => ({ name: o.name, value: values[i] })) });
  }
  if (new Set(variants.map(v => String(v.row.variant_id ?? v.row.id))).size !== rows.length) return null;
  return { options, variants, allValuesSeen: block.all_values_seen === true };
}

// The served row the buyer's words name, or null. No sibling count is needed:
// the words must still name that one row if the shop sold EVERY combination of
// the values it lists. A row we never saw could then only be another one. The
// result says which option was named. It never says another is not sold.
function listedChoice(query, product) {
  if (!product || product.variants_incomplete || product.complete === false || product.coherent === false) return null;
  const listed = listedOptions(product);
  if (!listed?.allValuesSeen) return null;
  const total = listed.options.reduce((n, o) => n * o.values.length, 1);
  if (total > MAX_COMBINATIONS) return null;
  const facts = { title: product.title, brand: product.brand, model: product.model, options: listed.options };
  const seen = assess(query, { ...facts, variants: listed.variants })?.choice;
  if (!seen) return null;
  const every = listed.options.reduce((rows, o) => rows.flatMap(row =>
    o.values.map(value => [...row, { name: o.name, value }])), [[]]).map(selected_options => ({ selected_options }));
  const only = assess(query, { ...facts, variants: every }, MAX_COMBINATIONS)?.choice;
  if (!only || !only.selected_options.every((o, i) => o.value === seen.selected_options[i].value)) return null;
  return { ...seen.row, selected_options: seen.selected_options };
}

// The row the buyer's words name, by the shop's own list or by a complete set
// of rows, whatever its stock. Null when the words leave any doubt.
function namedOption(query, product) {
  if (!query || !product || !Array.isArray(product.variants)) return null;
  const facts = { title: product.title || product.canonical_title || product.name,
    brand: product.brand || product.vendor, model: product.model };
  const listed = listedChoice(query, { ...product, ...facts });
  if (listed) return product.variants.find(v => (v?.variant_id ?? v?.id) === (listed.variant_id ?? listed.id)) ?? null;
  if (coverage(product, { native: true }) !== 'complete') return null;
  return assess(query, { ...facts, variants: product.variants, options: product.options,
    variant_count: product.variant_count, variants_page_info: product.variants_page_info })?.choice ?? null;
}

// Whether this listing's own values account for all of the buyer's extra
// words. For display only. It is not a witness or a choice.
function listingAgrees(query, product, variant, work = { left: MAX_ORDER_STEPS }) {
  const req = request(query, product);
  if (!req?.text) return Boolean(req?.whole);
  const values = optionsOf(variant).filter(o => o.name && o.value && (!req.axis || o.name === req.axis))
    .map(shownValue);
  if (!values.length) return false;
  const text = spoken(req.text);
  if (everyReading(text, values, () => true)) return true;
  // A looser spelling names this row only if no other listed value fits it.
  // So the provider must list this row's value, and list them all.
  const listed = shownLists(product);
  const loose = new Set(values.filter(o => listed.some(l => l.name === o.name && l.values.length < MAX_LISTED &&
    l.values.some(value => shownValue({ name: l.name, value }).value === o.value))).map(o => o.name));
  if (!loose.size) return false;
  const own = new Set(values.map(o => o.name + '=' + o.value));
  const asked = w => text.some(t => (' ' + t + ' ').includes(' ' + w + ' ')), sizes = new Map();
  const choices = [];
  for (const c of listedChoices(values, listed.filter(l => !req.axis || l.name === req.axis))) {
    choices.push({ ...c, words: new Set([...spellings(c), ...(loose.has(c.name) ? looseSpellings(c, asked, sizes, work) : [])]) });
    if (work.left < 0) return false;
  }
  return everyReading(text, choices, picked => picked.every(c => own.has(c.name + '=' + c.value)));
}

// Display is a negative test. A failed strict parse does not mean the
// supplier contradicted a buyer. Compare only a named or recognizable
// value with an option actually present on this listing. These spellings
// must never be used as witnesses, variant choices or purchase evidence.
const printedSize = value => value.replace(/\s*\/\s*/g, ' ')
  .replace(/^(extra ){1,3}(large|small)$/, (s, _, base) => 'x'.repeat(s.split(' ').length - 1) + base[0])
  .replace(/^(x{1,3})-(large|small)$/, (_, prefix, base) => prefix + base[0])
  .replace(/^(?:(youth|petite|tall) )?(large|small|medium)$/, (_, group, size) => (group ? group + ' ' : '') + size[0]);
const pack = value => value.replace(/^(?:pack of (\d+)|(\d+)[ -]pack)$/, (_, a,b) => (a || b) + ' pack');
const clothing = /^(?:(?:youth|petite|tall) )?(?:x{0,3}[sl]|m|mini|full size|travel size|value size)$/;
const shoe = /^(?:(us|uk|eu) )?(\d+(?:\.\d+)?)$/;
// Normalize the display comparison on copies only. A spelling or a
// broader color family is never sufficient to identify a seller SKU.
const displayColor = value => value.replace(/\bgrey\b/g, 'gray');
const colors = /^(?:(?:dark|light|deep|pale|bright) )?(?:red|blue|green|black|white|gray|pink|yellow|purple|brown|orange|plum|berry|fig|gold|silver|cream|metallic|navy|beige|rose gold)$/;
const formats = /^(?:\d+ pack|set of \d+|refill|deluxe sample)$/;
// A row's or a listed value as the display checks compare it.
const shownValue = o => o.name === 'number' && /^\d+$/.test(o.value)
  ? { ...o, value: '#' + o.value } : { ...o, value: displayColor(o.value) };
// The buyer's words as the display checks read them, with and without a
// size or number label: "size m", "queen size", "no 5", but also "one size".
function spoken(text) {
  const base = displayColor(text.replace(/^(?:in (?:the )?|for )/, ''));
  const head = base.replace(/^size (?=.)/, '').replace(/^(?:no\.?|number|shade) (?=#?\d+(?: |$))/, '');
  return [...new Set([base, head, base.replace(/(.) size$/, '$1'), head.replace(/(.) size$/, '$1')])];
}
const sizeWords = { s: 'small', m: 'medium', l: 'large' };
// The ways a buyer writes one value: "extra large", "2x large", "pack of 3",
// "number 23" or "12 ounce". Display checks only, never evidence.
function spellings(o) {
  const { name, value } = o;
  const out = new Set(forms(o));
  if (name === 'number' && /^#\d+$/.test(value)) out.add(value.slice(1));
  // "us 9" only where the option itself says US. A plain 9 can be a UK size.
  const system = /^(us|uk|eu) size$/.exec(name);
  if (system && /^\d+(?:\.\d+)?$/.test(value)) out.add(system[1] + ' ' + value);
  const size = sizeRole.test(name) && /^(?:(youth|petite|tall) )?(x{0,3})([sml])$/.exec(printedSize(value));
  if (size && !(size[3] === 'm' && size[2])) {
    const [, group, xs, letter] = size, base = sizeWords[letter], k = xs.length;
    const words = !k ? [letter, base, ...(letter === 'm' ? ['med'] : [])] : [xs + letter, xs + '-' + base,
      xs + ' ' + base, xs + base, 'extra '.repeat(k) + base, ...(k > 1 ? [k + 'x ' + base, k + 'x-' + base, k + 'x' + letter] : [])];
    for (const w of words) out.add((group ? group + ' ' : '') + w);
  }
  const packed = /^(\d+) pack$/.exec(pack(value));
  if (packed) for (const w of [packed[1] + ' pack', packed[1] + '-pack', packed[1] + ' packs', 'pack of ' + packed[1]]) out.add(w);
  if (measuredRole.test(name)) {
    for (const [n, unit] of measurePair(value)) if (/oz$/.test(unit)) { out.add(n + ' ounce'); out.add(n + ' ounces'); }
  }
  return out;
}
// Ways to write a value that could also mean another one: a padded number, oz
// for a value printed in ml, a shade without its code, or a swapped word order.
// Used only by listingAgrees, and only against the provider's full list.
const joiners = /^(?:and|or|with|on|in|over|x|to|of|by|no|not|the)$/;
// `asked` says whether the buyer wrote a word, and only those words are
// reordered. A crafted request can write them all, so `work.left` also limits
// the steps for one listing. Below zero, the answer is "not confirmed".
const MAX_ORDER_STEPS = 2000;
function looseSpellings({ name, value }, asked, sizes, work) {
  const out = new Set();
  const number = name === 'number' && /^#0*(\d+)$/.exec(value);
  if (number) for (const zeros of ['', '0', '00']) { out.add(zeros + number[1]); out.add('#' + zeros + number[1]); }
  const pair = measuredRole.test(name) ? measurePair(value) : [];
  if (pair.some(([, unit]) => unit === 'ml')) {
    for (const [n, unit] of pair) if (/oz$/.test(unit)) for (const w of ['oz', ' oz', ' fl oz']) out.add(n + w);
  }
  const shade = /^(?:shade|color)$/.test(name);
  const coded = shade && (/^#\d+ ([^#]+)$/.exec(value) || /^([^#]+) #\d+$/.exec(value));
  if (coded) out.add(coded[1]);
  if (value === 'cal king') out.add('california king');
  if (value === 'california king') out.add('cal king');
  // "black white" and "white black" can be two colorways. Leave those alone.
  const parts = value.split(' ');
  if ((shade || sizeRole.test(name)) && (parts.length === 2 || parts.length === 3) &&
      parts.every(w => /^[\p{L}-]+$/u.test(w) && !joiners.test(w)) && parts.filter(w => colors.test(w)).length < 2) {
    const written = [];
    for (const w of parts) {
      if (!shade && !sizes.has(w)) sizes.set(w, [...spellings({ name: 'size', value: w })].filter(asked));
      const said = shade ? [w].filter(asked) : sizes.get(w);
      if (!said.length) return out;
      written.push(said);
    }
    const swap = (left, text) => {
      if (--work.left < 0) return;
      if (!left.length) { out.add(text); return; }
      left.forEach((ws, k) => ws.forEach(w => swap(left.filter((_, m) => m !== k), text ? text + ' ' + w : w)));
    };
    swap(written, '');
  }
  return out;
}
// This row's options beside every value the provider lists.
function listedChoices(options, listed) {
  const choices = new Map(options.map(o => [o.name + '=' + o.value, o]));
  for (const { name, values } of listed) {
    for (const value of values) {
      const v = shownValue({ name, value });
      if (!choices.has(name + '=' + v.value)) choices.set(name + '=' + v.value, v);
    }
  }
  return [...choices.values()];
}
// Read all of one of the texts as whole values, at most one per option name.
// True when it can be read, and every way to read it passes the test. False
// when that takes too long to tell.
function everyReading(texts, choices, test) {
  const padded = texts.map(text => ' ' + text + ' ');
  const words = choices.flatMap(c => [...(c.words ?? spellings(c))]
    .filter(w => padded.some(text => text.includes(' ' + w + ' '))).map(w => [c, w]));
  let budget = 20000, found = false, failed = false;
  const walk = (rest, used, picked) => {
    if (failed) return;
    if (!rest) { found = true; failed = !test(picked); return; }
    budget -= words.length;
    if (budget < 0) { failed = true; return; }
    for (const [c, w] of words) {
      if (!used.includes(c.name) && (rest === w || rest.startsWith(w + ' '))) {
        walk(rest.slice(w.length).trimStart(), [...used, c.name], [...picked, { ...c, word: w }]);
      }
    }
  };
  for (const text of texts) walk(text, [], []);
  return found && !failed;
}

function listingConflict(query, product, variant) {
  const req = request(query, product);
  if (!req?.text || /\b(?:or|either)\b/.test(req.text)) return false;
  const values = optionsOf(variant).filter(o => o.name && o.value);
  if (!values.length) return false;
  let text = displayColor(req.text.replace(/^in (?:the )?/, ''));
  // These name a product claim, not a value, unless this listing prints
  // one as a value. Judge the rest of the request.
  if (!values.some(o => /\b(?:colou?r changing|size inclusive)\b/.test(o.value))) text = text.replace(/(?:^| )(?:colou?r changing|size inclusive)(?= |$)/g, '').trim();
  // Peel off complete, agreeing values before examining a second axis.
  // A partial name such as "Large" inside "X-Large" is never consumed.
  // The request is respelled whatever it names, so respell every value too.
  const options = values.map(shownValue);
  const scoped = req.axis ? options.filter(o => o.name === req.axis) : options;
  const parsed = consume(text, scoped);
  if (!parsed.rest || parsed.overlap) return false;
  // The provider lists another value, and the whole request reads as it.
  // No vocabulary: any color, scent or size the seller names is recognized.
  // Only a whole reading counts: "extra large" ends with "large", "cal king"
  // with "king", and "number 23" with the row's own "23". When there are
  // several, each must name something this row is not.
  const listed = shownLists(product).filter(l => scoped.some(o => o.name === l.name));
  if (listed.length && everyReading(spoken(text), listedChoices(scoped, listed), picked => picked.some(c => {
    const own = scoped.find(o => o.name === c.name);
    return c.value !== own.value && !spellings(own).has(c.value) && !spellings(c).has(own.value) &&
      !ambiguousValue(c.word, own);
  }))) return true;
  text = parsed.rest;
  // A matching trailing dimension must not mask an earlier mismatch
  // ("White L" against Black / L). Require a whole, separate value.
  if (!req.axis && scoped.length > 1 && !clothing.test(printedSize(text)) &&
      !shoe.test(text) && !colors.test(text) && !/^extra wide$/.test(text)) {
    const suffixes = scoped.flatMap(o => [...forms(o)]).filter(v => text.endsWith(' ' + v));
    if (suffixes.length === 1) text = text.slice(0, -suffixes[0].length).trimEnd();
  }
  // A bare model year is not a requested numeric shoe size, unless this
  // listing prints four-digit values, such as a 1632 coin cell.
  if (!req.axis && /^(?:19|20)\d{2}$/.test(text) && !scoped.some(o => /^\d{4}$/.test(o.value))) return false;
  const label = /^(size|shoe size|width|shade|colou?r|finish|style|type|material|scent|fabric|volume|weight|capacity) (.+)$/.exec(text);
  const axis = req.axis || (label && role(label[1]));
  if (label && !req.axis) text = label[2];
  if (axis && /^(?:guide|chart|help|options?|reviews?|recommendations?|comparison)(?: |$)/.test(text)) return false;
  const size = printedSize(text);
  const measurement = measure(text);
  const requestedCode = /(?:^| )#(\d+)(?: |$)/.exec(text);
  const colorText = text.replace(/^#\d+ /, '').replace(/ #\d+$/, '');
  const color = colors.test(colorText) ? colorText : null;
  return options.some(o => {
    const { name, value } = o;
    const isSize = sizeRole.test(name);
    if (axis && axis !== name && !(axis === 'size' && isSize)) return false;
    if (forms(o).has(text) || ambiguousValue(text, o) || value === text) return false;
    if (isSize && size === printedSize(value)) return false;
    if (isSize && /^one[ -]size(?: fits all)?$/.test(value) && clothing.test(size)) return false;
    if (measuredRole.test(name) && measurement) {
      return measurePair(value).some(([n, unit]) => unit === measurement[1] && Number(n) !== Number(measurement[0]));
    }
    if (isSize && shoe.test(size)) {
      const [,system,number] = shoe.exec(size);
      const offered = shoe.exec(value);
      return !!offered && (Number(number) !== Number(offered[2]) ||
        !!(system && offered[1] && system !== offered[1]));
    }
    if (requestedCode && /^(?:number|shade|color)$/.test(name)) {
      const printed = /(?:^| )#(\d+)(?: |$)/.exec(value);
      if (printed && printed[1].replace(/^0+/, '') !== requestedCode[1].replace(/^0+/, '')) return true;
      // A shared code alone cannot disprove the accompanying shade name.
      if (!color || !value.replace(/#\d+/g, '').trim() || name === 'number') return false;
    }
    if (/^(?:style|type|format|pack)$/.test(name) && formats.test(pack(text))) return pack(value) !== pack(text);
    if (/^(?:shade|color)$/.test(name) && color) {
      // A broad blue request and a navy listing are compatible for
      // display. Specific hues and different printed codes still conflict.
      const printedColor = value.replace(/^#\d+ /, '').replace(/ #\d+$/, '');
      if ((color === 'blue' && printedColor === 'navy') || (color === 'navy' && printedColor === 'blue')) return false;
      return !(' ' + value + ' ').includes(' ' + color + ' ');
    }
    if (axis) return !text.startsWith(value + ' ') && !value.startsWith(text + ' ');
    if (isSize && clothing.test(size)) return clothing.test(printedSize(value));
    if (name === 'width') return /^(?:narrow|regular|wide|extra wide)$/.test(text);
    if (name === 'finish') return /^(?:(?:soft|velvet) matte|high shine|velvet|matte|satin|glossy|dewy)$/.test(text);
    // An unlabeled size cannot establish a safe lead on an opaque axis.
    return unnamedAxes.test(name) && clothing.test(size);
  });
}

module.exports = { MAX_ORDER_STEPS, optionsOf, assess, listedOptions, listedChoice, namedOption, coverage, confirmable, hasOptionRequest, listingAgrees, listingConflict };
