'use strict';

// A request-only provider listing has no merchant grant or trust row in the
// local catalog. Ask the authoritative admission functions for every observed
// seller name, brand and domain alias. Never use the display policy's cached
// fail-open answer to release a fresh external listing.
const SQL = `
  SELECT k.n::integer AS n,
         public.seller_registrable_domain(k.domain) IS NOT NULL
         AND (k.brand IS NULL OR public.seller_brand_key(k.brand) IS NOT NULL)
         AND (k.brand IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM public.seller_admissions a
           WHERE a.tier='excluded' AND a.withdrawn_at IS NULL
             AND a.selling_domain=public.seller_registrable_domain(k.domain)
             AND a.market IN ($3::text,'*')
         ))
         AND public.seller_exclusion_for_row(k.domain,k.brand,$3::text,NULL::text) IS NULL AS allowed
  FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS k(domain,brand,n)
  ORDER BY k.n`;

function requireEvidence(ok) {
  if (!ok) throw new Error("Incomplete catalog seller check");
}

async function admittedCandidates(candidates, { market, signal, queryWithBudget, preflight = false }) {
  requireEvidence(Array.isArray(candidates) && candidates.length <= 20 && /^[A-Z]{2}$/.test(market));
  if (!candidates.length) return [];
  const domains = [], brands = [], owners = [];
  for (const entry of candidates) {
    requireEvidence(Array.isArray(entry.domains) && entry.domains.length > 0 && entry.domains.length <= 3
      && Array.isArray(entry.brands) && entry.brands.length > 0 && entry.brands.length <= 4);
    for (const domain of entry.domains) {
      requireEvidence(typeof domain === "string" && domain.length <= 253 && /^[a-z0-9.-]+$/.test(domain));
      for (const brand of entry.brands) {
        requireEvidence((brand === null && (preflight || entry.item?.source === "shopify_global_catalog")) || (typeof brand === "string" && brand.trim()
          && brand.length <= 255 && !/[\x00-\x1f\x7f]/.test(brand)));
        domains.push(domain);
        brands.push(brand);
        owners.push(entry);
      }
    }
  }
  signal.throwIfAborted();
  const { rows } = await queryWithBudget(SQL, [domains, brands, market], { timeoutMs: 180 });
  signal.throwIfAborted();
  requireEvidence(Array.isArray(rows) && rows.length === owners.length);
  const excluded = new Set();
  rows.forEach((row, i) => {
    requireEvidence(row?.n === i + 1 && typeof row.allowed === "boolean");
    if (!row.allowed) excluded.add(owners[i]);
  });
  return candidates.filter(entry => !excluded.has(entry));
}

module.exports = { admittedCandidates };
