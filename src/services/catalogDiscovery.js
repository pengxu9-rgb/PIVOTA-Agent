'use strict';

// A partial index read can be reported in the original response, or on the
// gateway's route health. A default false on one cannot clear the other.
function seedTimedOut(meta, health = meta?.route_health) {
  return [meta, health].some(v => v?.external_seed_query_timeout === true ||
    v?.external_seed_skip_reason === 'query_timeout' || v?.external_seed_cache_status === 'query_timeout');
}

function terms(value) {
  if (typeof value !== 'string') return [];
  return value.slice(0, 512).normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[./]\p{N}+)?/gu) || [];
}

// Use the general product index for unconstrained product names, even if a
// cosmetics term occurs in them. Leave advice, ingredient and scope contracts
// with their dedicated paths. The caller verifies the private search hop.
function generalCatalogSearch(search, beautyLike) {
  if (!search || search.merchant_id || search.merchant_ids?.length || search.category ||
      (search.catalog_surface && search.catalog_surface !== 'all') ||
      search.search_quality_contract || search.semantic_contract ||
      search.min_price != null || search.max_price != null ||
      search.price_min != null || search.price_max != null) return false;
  const words = terms(search.query);
  if (!words.length) return false;
  if (!beautyLike) return true;
  return words.length >= 3 && !words.some(w =>
    /^(?:for|without|with|best|recommend|compare|versus|vs|under|free|how|should|sensitive)$/.test(w));
}

// Rank explicit whole product names, never infer variants, prices or stock.
// All option tokens must come from the same variant. Numeric tokens keep
// leading zeros, so a model or shade number cannot match another by prefix.
function exactProductRank(query, row) {
  const q = terms(query);
  if (q.length < 2 || !row) return 0;
  const title = terms(row.title || row.canonical_title || row.name);
  if (!title.length) return 0;
  const brand = terms(row.brand || row.vendor);
  const bases = [title, [...brand, ...title], [...title, ...brand]];
  const key = q.join(' ');
  if (bases.some(tokens => tokens.join(' ') === key)) return 3;
  const fits = tokens => (' ' + tokens.join(' ') + ' ').includes(' ' + key + ' ');
  const partial = bases.some(fits);
  const variants = Array.isArray(row.variants) ? row.variants : [];
  for (const v of variants.slice(0, 100)) {
    const attrs = v?.variant_attributes || v;
    const options = Array.isArray(attrs?.selected_options)
      ? attrs.selected_options.slice(0, 8).map(o => typeof o?.value === 'string' ? o.value : '').join(' ') : '';
    for (const label of [attrs?.title, options]) {
      const option = terms(label);
      if (option.length && bases.some(tokens => [...tokens, ...option].join(' ') === key)) return 3;
    }
  }
  if (partial) return 2;
  const available = new Set([...title, ...brand]);
  return new Set(q).size > 1 && q.every(t => available.has(t)) && title.some(t => q.includes(t)) ? 1 : 0;
}

function rankCatalogPage(query, products) {
  const ranked = products.map(product => ({ product, rank: exactProductRank(query, product) }));
  return ranked.sort((a, b) => b.rank - a.rank).map(r => r.product);
}

// V2 can carry the public listing for a gated seed independently of a click
// destination. Preserve its host only when it agrees with that exact page.
function seedLookupPage(card) {
  if (card?.source !== 'external_seed' || card.platform !== 'external' ||
      typeof card.canonical_url !== 'string' || !card.merchant_domain) return null;
  try {
    const url = new URL(card.canonical_url);
    if (url.protocol !== 'https:' || url.host !== card.merchant_domain || url.port ||
        url.username || url.password || url.search || url.hash || url.href !== card.canonical_url ||
        !/\/(?:p|products?|item|goods|pd|dp)\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/?$/i.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}

module.exports = { seedTimedOut, generalCatalogSearch, exactProductRank, rankCatalogPage, seedLookupPage };
