'use strict';

// Picks known products from our own tables and writes the queries for them.
// Read-only. A plain random draw, so each source keeps its real share; the same
// seed picks the same products while the tables hold still.
const { createHash } = require('node:crypto');

const SQL = `
  WITH held AS (
    SELECT cp.product_key AS key, cp.title, cp.brand, cp.product_type, cp.category, cp.category_path,
           cp.canonical_url, cp.source_product_id, cp.pivota_signature_id, cp.content_key,
           s.external_product_id, s.destination_url,
           CASE WHEN s.id IS NULL THEN 'connected' ELSE 'listing' END AS source,
           EXISTS (SELECT 1 FROM index_pipeline_state i
                    WHERE i.content_key = cp.content_key AND i.serving_eligible = TRUE) AS servable
      FROM catalog_products cp
      LEFT JOIN LATERAL (SELECT id, external_product_id, destination_url FROM external_product_seeds e
                          WHERE e.attached_product_key = cp.product_key AND e.status = 'active'
                          ORDER BY e.id LIMIT 1) s ON TRUE
     WHERE cp.suppressed_at IS NULL AND COALESCE(cp.title, '') <> ''
    UNION ALL
    SELECT e.id::text, e.title, e.seed_data->>'brand', e.seed_data->>'product_type', e.seed_data->>'category', NULL,
           e.canonical_url, NULL, NULL, NULL, e.external_product_id, e.destination_url, 'unattached', NULL
      FROM external_product_seeds e
     WHERE e.status = 'active' AND e.market = $1 AND COALESCE(e.attached_product_key, '') = '' AND COALESCE(e.title, '') <> ''
  )
  SELECT * FROM held ORDER BY md5(key || $2) LIMIT $3`;

const BEAUTY = /\b(?:beauty|skin ?care|make ?up|cosmetics?|hair|fragrances?|perfumes?|nails?|bath|body care|lips?|lip(?:stick|gloss|liner)s?|mascaras?|eye ?(?:liner|shadow|brow)s?|foundations?|concealers?|blush(?:es)?|serums?|cleansers?|sunscreens?|toners?|moisturi[sz]ers?|shampoos?|conditioners?|face masks?)\b/i;
const groupOf = row => (BEAUTY.test([row.category_path, row.category, row.product_type].filter(Boolean).join(' ').replace(/[_/-]/g, ' ')) ? 'beauty' : 'other');

const words = value => String(value || '').normalize('NFKC').match(/[\p{L}\p{N}][\p{L}\p{N}'’.&-]*/gu) || [];
const isSize = w => /^\d/.test(w) || /^(?:ml|g|kg|oz|fl|cm|mm|pack|pcs|set)$/i.test(w);

// title: what a shopper pastes. brand_type: brand and kind of product.
// describe: the title's own words without brand, size or code.
function queriesFor(row) {
  const title = words(String(row.title).split(' | ')[0]).join(' ').slice(0, 180).trim();
  const brand = words(row.brand).join(' ');
  const kind = words(row.product_type || String(row.category_path || row.category || '').split('/').pop().replace(/[_-]/g, ' ')).join(' ');
  const skip = new Set(words(row.brand).map(w => w.toLowerCase()));
  const plain = words(title).filter(w => !skip.has(w.toLowerCase()) && !isSize(w)).slice(0, 6).join(' ');
  return {
    title,
    ...(brand && kind && !kind.toLowerCase().includes(brand.toLowerCase()) ? { brand_type: brand + ' ' + kind } : {}),
    ...(plain && plain.toLowerCase() !== title.toLowerCase() ? { describe: plain } : {}),
  };
}

function toKnown(row) {
  return {
    id: createHash('sha256').update(String(row.key)).digest('hex').slice(0, 12),
    ids: [...new Set([row.external_product_id, row.source_product_id, row.key, row.pivota_signature_id, row.content_key].filter(Boolean).map(String))],
    urls: [...new Set([row.canonical_url, row.destination_url].filter(Boolean))],
    title: row.title, brand: row.brand || null, group: groupOf(row), source: row.source,
    held: true, servable: row.servable ?? null, queries: queriesFor(row),
  };
}

// Half beauty, half not. A short half is reported, never topped up in silence.
function pick(rows, total) {
  const half = Math.ceil(total / 2), known = rows.map(toKnown), seen = new Set();
  const take = group => known.filter(k => k.group === group && !seen.has(k.id) && seen.add(k.id)).slice(0, group === 'beauty' ? half : total - half);
  return [...take('beauty'), ...take('other')];
}

async function sample(query, { market = 'US', seed = 'recall-1', total = 300 } = {}) {
  const { rows } = await query(SQL, [market, seed, total * 30]);
  return pick(rows, total);
}

module.exports = { SQL, groupOf, pick, queriesFor, sample, toKnown };
