// A projection guard, independent of retrieval rank. Only a literal option
// request can supply a lead. More complicated requests remain a choice list.
// Symbols stay on internal rows and cannot be asserted by JSON input.
export const optionProof = Symbol("catalog option evidence");
export const incompleteCatalog = Symbol("incomplete provider response");

const clean = s => typeof s === "string" && s.length <= 512
  ? s.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase() : "";
const variant = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/;

export function optionNumber(v) {
  return typeof v?.id === "string" ? variant.exec(v.id)?.[1] ?? null : null;
}

// Checked again after the broker copies a row. Wire data cannot create
// this proof, and changing the page or the tracked option invalidates it.
export function provenId(item) {
  const proof = item?.[optionProof];
  if (!proof || proof.url !== item.product_url || proof.tracked !== item.matched_shopify_variant_id ||
      proof.host !== item.merchant_domain || !Array.isArray(item.catalog_variants)) return null;
  const rows = item.catalog_variants.filter(v => v?.shopify_variant_id === proof.tracked);
  return rows.length === 1 && rows[0].product_url === proof.url ? proof.number : null;
}

// A supplier may return the same parent URL on every sibling. A deep link
// is usable only on its own option. Never truncate a query to create a URL.
export function commonParent(urls) {
  const page = urls[0];
  return page && !/[?#]/.test(page) && urls.every(url => url === page) ? page : null;
}

// Uncertain code padding can preserve an exact parent, never an option.
// No numeric conversion or code equivalence in the selection path.
export function uncertainCode(query, title, options) {
  const q = clean(query);
  const suffix = / #(\d+)$/u.exec(q);
  if (!suffix || q.slice(0, suffix.index) !== clean(title)) return false;
  return options?.some(o => {
    const code = /^#(\d+)(?: |$)/u.exec(clean(o.label))?.[1];
    return code && code !== suffix[1] && code.replace(/^0+/, "") === suffix[1].replace(/^0+/, "");
  });
}

// Match whole merchant option values in either order, without splitting
// compound labels, dropping qualifiers or rewriting units, codes or sizes.
// Reject overlapping interpretations instead of preferring field order.
function covers(rest, options) {
  const remaining = options.map(o => clean(o.label));
  while (remaining.length) {
    const matches = remaining.filter(value => value && (rest === value || rest.startsWith(value + " ")));
    if (matches.length !== 1) return false;
    rest = rest.slice(matches[0].length).trimStart();
    remaining.splice(remaining.indexOf(matches[0]), 1);
  }
  return !rest;
}

export function requestedOption(query, title, brand, variants) {
  const q = clean(query), name = clean(title), maker = clean(brand);
  if (!name || !q || q === name || /#\d/u.test(name) || variants.length > 100 ||
      /\b(?:not|without|excluding|except|or)\b|(?:^|\s)-\S/u.test(q)) return null;
  const names = [name];
  if (maker) names.push(maker + " " + name);
  const prefixes = names.filter(base => q.startsWith(base + " "));
  if (prefixes.length !== 1) return null;
  const rest = q.slice(prefixes[0].length + 1);
  const ids = new Set();
  let schema, match;
  for (const v of variants) {
    const id = optionNumber(v);
    if (!id || ids.has(id) || !Array.isArray(v.options) || !v.options.length || v.options.length > 8) return null;
    ids.add(id);
    const names = v.options.map(o => clean(o?.name)).sort();
    if (new Set(names).size !== names.length || v.options.some(o => !clean(o?.label))) return null;
    // Only known option roles can bind. Unknown roles still display as choices.
    if (!names.every(axis => /^(?:colou?r|shade|size|shoe size|title|type|width|fit|length|style|finish|material|fabric|frame colou?r|scent|capacity|volume|weight|pack size|flavou?r|pattern|model)$/u.test(axis))) return null;
    const axes = JSON.stringify(names);
    if (schema && schema !== axes) return null;
    schema = axes;
    if (!covers(rest, v.options)) continue;
    if (match) return null;
    match = v;
  }
  return match ?? null;
}
