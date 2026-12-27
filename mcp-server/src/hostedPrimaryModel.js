import discovery from "../../src/services/catalogDiscovery.js";

// Negative evidence for an explicit model search, never an assertion that
// a listing is right, an option is available, or the catalog is exhausted.
// Require a name, then a series and code or a compound code. A price,
// quantity or short name followed by one simple token is too ambiguous.
const namedCode = /^([a-z]{3,24})(?: ([a-z]{2,24}))? ([a-z]{1,8}\p{Pd}?\d{2,6}(?:[a-z]{1,6}\d{0,4})?)(?=$| |[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])/u;
const fold = text => text.normalize("NFKC").toLowerCase();
const compact = text => text.replace(/[^a-z0-9]/g, "");
const words = text => text.match(/[a-z]{3,}/g) || [];

function modelEvidence(query) {
  if (!discovery.productSearchText(query)) return null;
  const q = fold(query);
  const match = namedCode.exec(q);
  if (!match || (!match[2] && (!/^[a-z]{2}/u.test(match[3]) || !/\p{Pd}|\d[a-z]/u.test(match[3])))) return null;
  const code = compact(match[3]);
  // Keep a shortened compound model too. A substring of a brand alone
  // ("Sony" inside "Sonya") is not evidence.
  const suffix = code.match(/\d{2,}[a-z][a-z0-9]*$/)?.[0];
  // Extra descriptor words such as "body" in a camera request are not
  // sufficient product identity on their own.
  const names = new Set([match[1], match[2]].filter(Boolean));
  const model = new RegExp("(?:^|[^a-z0-9])" + code.match(/[a-z]+|\d+/g).join("[ ._-]*") + "(?![0-9])");
  return text => {
    const normal = fold(text);
    return model.test(normal) || (suffix && compact(normal).includes(suffix)) || words(normal).some(word => names.has(word));
  };
}

// Read only the seller's product evidence. A query echoed in a ranking
// explanation is not evidence. Unknown or oversized records keep their place.
const fields = ["title", "name", "canonical_title", "brand", "vendor", "merchant_name", "store_name", "seller_name",
  "model", "sku", "mpn", "category", "canonical_category", "category_path", "product_type", "tags",
  "description", "summary", "snippet", "attributes", "options", "listed_options", "variants", "offers",
  "external_product_id", "platform_product_id",
  "canonical_url", "destination_url", "external_url", "url", "product_url"];

function unsupportedSeed(row, evidence) {
  if (row?.source !== "external_seed" || row.platform !== "external" || typeof row.title !== "string" ||
      !/[a-z]{3}/i.test(row.title) || /[^\p{sc=Latin}\p{M}\p{N}\p{P}\p{S}\s]/u.test(row.title)) return false;
  // A truncated option list cannot exclude a model. Withhold only when
  // the parent names a different brand and all visible evidence is unrelated.
  if ((row.variants_incomplete || row.variants_count > (row.variants?.length ?? 0)) &&
      (typeof row.brand !== "string" || !/^[a-z][a-z .-]{2,48}$/i.test(row.brand))) return false;
  let visits = 512, chars = 32768;
  function possible(value, depth) {
    if (--visits < 0 || depth > 6) return true;
    if (typeof value === "string") return (chars -= value.length) < 0 || evidence(value);
    if (!value || typeof value !== "object") return false;
    for (const key in value) {
      if (!Object.hasOwn(value, key) || key === "pivota") continue;
      if (possible(value[key], depth + 1)) return true;
    }
    return false;
  }
  const details = row.attributes?.pivota;
  return !possible(details?.compat, 0) && !possible(details?.visible_option_labels, 0) &&
    !fields.some(field => possible(row[field], 0));
}

// Applied to the hosted response only, after the original primary has
// determined the wait budget, scope, safety, deduplication and page. Never
// mutate a cached page or a provider row. Keep every real continuation.
export function guardHostedModels(value, query, duplicate) {
  const decision = value.metadata?.search_decision;
  if (!value.products?.length || value.products.length > 50 || value.status !== "success" || value.success !== true ||
      value.data || value.counts || value.note || value.message || value.messages?.length || value.follow_up_questions?.length ||
      value.affiliate_catalog_results?.length || decision?.catalog_match || value.metadata?.discovery ||
      (value.intent?.primary_domain && value.intent.primary_domain !== "other")) return value;
  const evidence = modelEvidence(query);
  if (!evidence) return value;
  const products = value.products.filter(row => !unsupportedSeed(row, evidence) || duplicate(row));
  if (products.length === value.products.length) return value;
  const out = { ...value, products, has_good_match: false, match_confidence: 0,
    note: "Some primary listings lacked evidence for the requested model and were withheld. This does not rule out other matches.",
    metadata: { ...value.metadata, rows_withheld: true } };
  if (Array.isArray(value.results)) out.results = products;
  for (const key of ["reply", "assistant_text", "assistant_message", "match_tier"]) delete out[key];
  if (!products.length && decision?.final_decision === "products_returned") {
    out.metadata.search_decision = { ...decision, final_decision: "no_candidates" };
  }
  const complete = discovery.completeCatalogPage(value);
  if (value.pagination) out.pagination = { ...value.pagination };
  if (value.metadata?.pagination) out.metadata.pagination = { ...value.metadata.pagination };
  for (const fields of [out, out.pagination, out.metadata, out.metadata.pagination]) {
    if (!fields) continue;
    for (const key of ["total", "total_count", "total_results"]) {
      if (!(key in fields)) continue;
      if (complete) fields[key] = products.length;
      else delete fields[key];
    }
    if (complete && !products.length && "total_pages" in fields) fields.total_pages = 0;
  }
  return out;
}
