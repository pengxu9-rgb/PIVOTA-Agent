'use strict';

// Process-owned seller translations of specific SKUs. A shard covers one
// visibility scope and catalog revision. The authenticated reader must choose
// the shard before lookup. Tool arguments cannot define a shard or a title.
const { MAX_QUERY_LENGTH } = require('./catalogSearchQuery');
const LOCALES = ['zh-Hans', 'zh-Hant', 'ja', 'ko'];
const EAST = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]+/gu;
const IDENTITY = ['product_key','sku_key','merchant_id','source_product_id','source_variant_id','platform'];
const MAX_RECORDS = 20000;
const MAX_POSTINGS = 1500000;
const MAX_SCAN = 1024;
const issued = new WeakSet();
const id = s => typeof s === 'string' && /^[a-z0-9][a-z0-9:_.-]{0,254}$/iu.test(s);
const text = s => typeof s === 'string' && s.length > 0 && s.length <= 512 &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s) && s.trim() === s;

// Only an accelerator. A posting never certifies a product. Use the same
// particle boundaries as structuredIntent.matches, then verify every query
// term and measured pair against ONE unmodified native title.
function anchors(s) {
  return new Set(s.normalize('NFKC').replace(/[の的]/gu,' ').match(EAST) || []);
}

function createCatalogProductEvidence({market, currency, revision, records}) {
  if (typeof market !== 'string' || !/^[A-Z]{2}$/.test(market) ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      !id(revision) || !Array.isArray(records) || records.length > MAX_RECORDS) {
    throw new TypeError('invalid evidence scope');
  }
  const postings = new Map();
  const skus = new Set(), variants = new Set(), products = new Map(), parents = new Map();
  let size = 0;
  for (const r of records) {
    if (!r || !IDENTITY.every(k => id(r[k])) || r.platform !== 'shopify' ||
        !/^[1-9][0-9]*$/.test(r.source_variant_id) || r.sku_key.endsWith('::canonical') ||
        !text(r.title) || anchors(r.title).size || (r.brand != null && !text(r.brand)) ||
        (r.market !== undefined && r.market !== market) || (r.currency !== undefined && r.currency !== currency) ||
        (r.revision !== undefined && r.revision !== revision) ||
        !r.titles || typeof r.titles !== 'object' || Array.isArray(r.titles) ||
        (r.titles.en !== undefined && r.titles.en !== r.title)) {
      throw new TypeError('invalid product evidence');
    }
    // Reject inconsistent identities at build time. Silently dropping a
    // conflicting record could make the remaining option appear unique.
    const parent = JSON.stringify([r.merchant_id,r.source_product_id]);
    const variant = JSON.stringify([r.merchant_id,r.source_variant_id]);
    if (skus.has(r.sku_key) || variants.has(variant) ||
        (products.has(r.product_key) && products.get(r.product_key) !== parent) ||
        (parents.has(parent) && parents.get(parent) !== r.product_key)) {
      throw new TypeError('conflicting product evidence');
    }
    skus.add(r.sku_key);
    variants.add(variant);
    parents.set(parent,r.product_key);
    products.set(r.product_key,parent);
    const facts = Object.fromEntries(IDENTITY.map(k => [k,r[k]]));
    for (const locale of LOCALES) {
      if (!Object.hasOwn(r.titles,locale)) continue;
      const native_title = r.titles[locale];
      if (!text(native_title)) throw new TypeError('invalid native title');
      const terms = anchors(native_title);
      if (!terms.size) continue;
      const entry = Object.freeze({...facts, title:r.title, brand:r.brand ?? null,
        market,currency,revision,locale,native_title});
      issued.add(entry);
      for (const term of terms) {
        if (++size > MAX_POSTINGS) throw new RangeError('evidence index too large');
        if (!postings.has(term)) postings.set(term,[]);
        postings.get(term).push(entry);
      }
    }
  }
  // Input is the existing privacy-screened parser result, never raw tool
  // arguments. No query text is stored and no locale label is needed.
  return function lookup(parsed, scope) {
    const intent = parsed?.intent;
    const matchesModel = scope?.matchesModel;
    if (matchesModel !== undefined && typeof matchesModel !== 'function') return [];
    if (scope?.market !== market || scope?.currency !== currency ||
        typeof intent?.matches !== 'function' || typeof intent.content !== 'string' ||
        intent.content.length > MAX_QUERY_LENGTH || parsed.excludedIngredientIds?.length ||
        parsed.excludedPhrases?.length) return [];
    let list;
    for (const term of anchors(intent.content)) {
      const hits = postings.get(term);
      if (!hits) return [];
      if (!list || hits.length < list.length) list = hits;
    }
    // Never truncate an ambiguous set and return a spurious singleton.
    if (!list || list.length > MAX_SCAN) return [];
    let result;
    for (const entry of list) {
      if (!intent.matches(entry.native_title,entry.brand || '')) continue;
      // The injected local model check retains its private code in the
      // reader. Filter each native title before testing SKU ambiguity.
      if (matchesModel) {
        let ok;
        try {
          ok = matchesModel({ source_table:'catalog_products', source_variant_id:entry.source_variant_id,
            title:entry.native_title, brand:entry.brand });
        } catch { return []; }
        if (ok === false) continue;
        if (ok !== true) return [];
      }
      if (result && (result.sku_key !== entry.sku_key || result.native_title !== entry.native_title)) return [];
      result = entry;
    }
    return result ? [result] : [];
  };
}

// Verify the exact current SQL row. A stale index, fallback URL variant,
// remapped seller or mismatched canonical title cannot corroborate an offer.
// All current stock, price, currency and URL evidence comes from SQL.
function boundProductEvidence(entry,row,scope) {
  return issued.has(entry) && scope?.market === entry.market && scope?.currency === entry.currency &&
    row?.source_table === 'catalog_products' && row._semantic_bound === true && !row._variant_conflict &&
    row.currency === entry.currency && row.title === entry.title &&
    (entry.brand === null || row.brand === entry.brand) &&
    IDENTITY.every(k => row[k] === entry[k]);
}

module.exports = { createCatalogProductEvidence, boundProductEvidence };
