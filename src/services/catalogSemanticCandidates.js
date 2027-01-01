'use strict';

const { prepareShopifyQuery, hasSensitiveCatalogText } = require('./catalogSearchQuery');
const { optionText, retains } = require('./catalogLanguageBridge');

const LIMIT = 20;
const MIN_SCORE = 0.65;
const MIN_MARGIN = 0.025;
const EAST = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;
const NEGATIVE = /(?:不含|不带|不帶|不要|不想|不接受|无|無|除外|なし|無し|抜き|ない|以外|없는|제외|없이|아닌|\b(?:not?|without|free|except|excluding)\b)/iu;
const SPEC = /(\d+(?:\.\d+)?)\s*[-‐]?\s*(mm|cm|km|mg|kg|ml|oz|lb|inch|ft|gb|tb|mah|khz|hz|kw|w|l|g|m|pack|pcs?|count|ct)(?![a-z])/giu;
const codes = text => text.match(/\b(?:[a-z]{1,8}-?\d+[a-z0-9]*|(?:type|usb)[ -][a-z])\b/giu) || [];
const ascii = text => text.match(/[a-z]+/giu) || [];
const measures = text => [...text.matchAll(SPEC)].map(x => x[1] + x[2]).sort();
const values = text => (text.match(/\d+(?:\.\d+)?/gu) || []).sort();
const same = (a,b) => a.join('|') === b.join('|');

// A candidate is only a key. No price, title, seller, variant or URL from
// an index may enter an answer. The callback is trusted, synchronous and
// local to this process. A malformed ranking invalidates the entire list.
function semanticCandidates(text, retrieve, market, currency) {
  if (typeof retrieve !== 'function' || !text || !EAST.test(text) || NEGATIVE.test(text)) return null;
  const clean = prepareShopifyQuery(text);
  if (!clean || clean.redactions || clean.text !== text || hasSensitiveCatalogText(text)) return null;
  const q = optionText(text).toLowerCase();
  const specs = measures(q);
  // Avoid unsupported bare numbers and incompatible quantities, e.g.
  // shoe sizes, unspecified counts or percentages without matching units.
  if (!specs.length || values(q).length !== specs.length || !EAST.test(q)) return null;
  try {
    const list = retrieve(text, { market, currency, limit: LIMIT });
    if (!Array.isArray(list) || !list.length || list.length > LIMIT) return null;
    const scores = new Map();
    let prev = 1;
    for (const hit of list) {
      const key = hit?.product_key;
      const score = hit?.score;
      if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9:_.-]{0,254}$/iu.test(key) ||
          scores.has(key) || !Number.isFinite(score) || score < -1 || score > prev) return null;
      scores.set(key, score);
      prev = score;
    }
    if (list[0].score < MIN_SCORE) return null;
    return { scores, q, specs };
  } catch { return null; }
}

function semanticScore(plan, row) {
  if (!plan || row.source_table !== 'catalog_products' || !row._semantic_bound ||
      !row.source_variant_id || row._variant_conflict || !row.merchant_id ||
      !row.title || EAST.test(row.title) || NEGATIVE.test(row.title)) return null;
  const score = plan.scores.get(row.product_key);
  if (!Number.isFinite(score)) return null;
  const original = optionText(row.title).toLowerCase();
  // Catalog model numbers aren't measures. Only a leading model after
  // the actual brand can be ignored, never a numeric option or size.
  const brand = String(row.brand || '').normalize('NFKC').trim().toLowerCase();
  const title = brand && original.startsWith(brand + ' ')
    ? original.slice(brand.length + 1).replace(/^[a-z]{2}-\d{2,4} /u, '') : original;
  const {q, specs} = plan;
  if (!same(specs, measures(title)) || !same(values(q), values(title))) return null;
  // Match attached attributes using the bridge's longest unambiguous
  // option spellings. A missing proof cannot be replaced by cosine.
  if (!retains(q, brand ? brand+' '+title : title)) return null;
  const words = new Set(ascii(original));
  if (!ascii(q).every(term => words.has(term))) return null;
  if (!codes(q).every(code => codes(original).includes(code))) return null;
  return score;
}

// Structural filtering happens before measuring the nearest alternative.
// Missing evidence or close compatible neighbors suppress a guess. Never
// use price or stable SKU order to resolve semantic ambiguity.
function exactProjection(projected, row, source) {
  if (!projected || !row.title) return false;
  const tokens = s => optionText(s).toLowerCase()
    .replace(/([0-9])(?=[a-z])/gu, '$1 ').replace(/([a-z])(?=[0-9])/gu, '$1 ')
    .match(/[a-z]+|[0-9]+(?:\.[0-9]+)?/gu) || [];
  const expected = tokens(projected);
  // No unrequested modifiers, missing options or inferred brand aliases.
  const primary = optionText(row.title).toLowerCase();
  const brand = String(row.brand || '').normalize('NFKC').trim().toLowerCase();
  const title = brand && primary.startsWith(brand+' ')
    ? primary.slice(brand.length + 1).replace(/^[a-z]{2}-\d{2,4} /u,'') : primary;
  const segments = source.match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}ー]+/gu) || [];
  if (segments.length > ascii(projected).length - ascii(source).length) return false;
  const sorted = expected.sort();
  return same(sorted,tokens(primary).sort()) || same(sorted,tokens(title).sort()) ||
    (brand && same(sorted,tokens(brand+' '+title).sort()));
}

function bestSemantic(entries) {
  const ranked = entries.sort((a,b) => b.score - a.score);
  if (!ranked.length || !ranked[0].proof || ranked[0].score < MIN_SCORE ||
      (ranked.length > 1 && ranked[0].score - ranked[1].score < MIN_MARGIN)) return null;
  return ranked[0];
}

module.exports = { semanticCandidates, semanticScore, bestSemantic, exactProjection };
