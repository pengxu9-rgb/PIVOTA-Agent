import discovery from "../../src/services/catalogDiscovery.js";

// Negative evidence for an explicit model search, never an assertion that
// a listing is right, an option is available, or the catalog is exhausted.
// Require a name, then a series and code or a compound code. A price,
// quantity or short name followed by one simple token is too ambiguous.
const codeToken = /(?:^|[^a-z0-9])([a-z]{1,8}-?\d{1,6}(?:[a-z]{1,6}\d{0,4})?)(?=$|[ \p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])/gu;
const beforeCode = /(?:^|[ \p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])([a-z]{3,24})(?: ([a-z]{2,24}))?$/u;
const fold = text => text.normalize("NFKC").toLowerCase().replace(/\p{Pd}/gu, "-");
const words = text => text.match(/[a-z]{2,}/g) || [];
// A single mention does not establish positive intent. Check the language
// around the code in both directions. These vetoes never choose a product.
function ambiguousContext(context) {
  // A second number, punctuated comparison, or abbreviated model can escape
  // the code tokenizer. Withhold no rows if the rest isn't plain prose.
  if (/[^\p{L}\p{M} ]/u.test(context)) return true;
  const prose = context.replace(/ +/g, " ");
  if (/\b(?:and|or|nor|but|besides|except\w*|exclu[ds]\w*|avoid\w*|alternatives?|minus|skip|neither|not|without)\b/u.test(prose) ||
      /\b(?:other than|apart from|instead of|different from)\b/u.test(prose)) return true;
  // A reference for comparison, similarity or substitution is not
  // necessarily the requested item, even if it is the only model code.
  if (/\b(?:no|vs|versus|than|like|unlike|similar|comparable|compar[ei]\w*|equivalent|prefer\w*|dislike\w*)\b/u.test(prose)) return true;
  // CJK operators can be attached directly to the identifier or split
  // across spaces. Do not require Latin word boundaries for them.
  const joined = prose.replace(/ /g, "");
  // Choice particles can be attached to either side of a Latin name.
  // Veto even if the named model is absent from the returned listings.
  if (/[还還]是|要[么麼]|どちら|どっち|どれ|それとも|중에서/u.test(joined) ||
      /(?:^|[a-z ])(?:か|이나|나|든지|든)|(?:か|나|든지|든)(?:[a-z ]|$)/u.test(prose)) return true;
  if (/[比似]|相同|同款|一样|一樣|替代|討厭|讨厌|嫌|同じ|ような|みたい|対して|비교|보다|비슷|유사|같은|싫|선호/u.test(joined)) return true;
  // Negation can attach to a verb or cross a spacing boundary. Treat
  // grammatical markers as uncertainty regardless of the product or verb.
  return /除|以外|或|以及|不|非|[别別]|避|代替|之外/u.test(joined) ||
    /抜き|なし|ない|ません|ではな|じゃな|でなく|を外|外して|ほか|または|もしくは|より|代わり/u.test(joined) ||
    /제외|말고|빼|대신|아닌|아니|아님|않|외에|이외|없이|다른|피하|또는|혹은/u.test(joined) ||
    /(?:^|[a-z ])(?:안|못)(?:[a-z ]|$)/u.test(prose) ||
    /(?:^|[a-z ])(?:和|と|와|과)|(?:和|と|와|과)(?:[a-z ]|$)/u.test(prose);
}

function modelEvidence(query) {
  if (!discovery.productSearchText(query)) return null;
  const q = fold(query);
  // The product description can come first. Do not choose between two
  // codes or drop an alternative that the buyer explicitly asked for.
  const codes = [...q.matchAll(codeToken)];
  if (codes.length !== 1 || !codes[0][0].startsWith(" ")) return null;
  const code = codes[0][1], prefix = q.slice(0, codes[0].index);
  const suffixText = q.slice(codes[0].index + codes[0][0].length);
  if (ambiguousContext(prefix) || ambiguousContext(suffixText)) return null;
  const name = beforeCode.exec(prefix);
  if (!name) return null;
  // A hyphenated identifier or alternating letters and numbers. A
  // short code needs a printed series, to avoid sizes and power ratings.
  const compound = /^[a-z]{2,}(?:-\d{3,}|-?\d{2,}[a-z]{2,}\d+)$/.test(code);
  if (!compound && (!/^[a-z]\d{2,6}$/.test(code) || !name[2] ||
      !/ [A-Z]{3,4}$/.test(query.normalize("NFKC").slice(0, prefix.length)))) return null;
  // "pads for Maker AB-123CD4" names Maker. "for" supplies no evidence.
  const names = new Set(compound ? [name[2] || name[1]] : [name[1], name[2]]);
  // A model mentioned after another phrase may be the reference point
  // for a choice. Even outside known grammar, never narrow a mixed page
  // around a fully named candidate in that position. A code alone or
  // compatibility shorthand in a variant is not a fully named candidate.
  const identity = compound ? name[2] || name[1] : name[1] + " " + name[2];
  const hasLead = prefix.slice(0, -identity.length).trim().length > 0;
  // Require the full name and code to anchor one edge of the request.
  // An identifier embedded in a sentence can just be a reference, even
  // when the only result is a different product and no listing names it.
  if (hasLead && suffixText.trim()) return null;
  const parts = code.match(/[a-z]+|\d+/g);
  const model = new RegExp("(?:^|[^a-z0-9])" + parts.join("[ ._-]*") + "(?![0-9])");
  const suffix = parts.length === 4 && new RegExp("(?<![0-9])" + parts.slice(1).join("[ ._-]*") + "(?![0-9])");
  // Compatible siblings often use shorthand, e.g. AB-123XY4/5 or
  // AB-123XY4 with a separate XY5 option. Retain these for inspection.
  const short = parts.length === 4 && new RegExp("(?:^|[^a-z0-9])" + parts.slice(2).join("[ ._-]*") + "(?![0-9])");
  const sibling = new RegExp("[/,&+|] *" + parts.at(-1) + "(?![a-z0-9])");
  // A different number on the same printed series contradicts brand-only
  // overlap. A short code needs its explicit series in the listing too.
  const family = parts.length >= 4 ? parts : !compound ? [name[2], ...parts] : null;
  const series = family && new RegExp("(?:^|[^a-z0-9])" +
    family.map(part => /^\d/.test(part) ? "\\d{1,6}" : part).join("[ ._-]*") + "(?![a-z0-9])");
  const named = hasLead && new RegExp("(?:^|[^a-z0-9])" +
    [...identity.split(" "), ...parts].join("[ ._-]*") + "(?![a-z0-9])");
  // Retaining a possible match and keeping the page's positive claim need
  // different evidence. Require a whole identifier at the start of a
  // product name or alone in a model field. A mention in prose, a link or
  // shorthand for a sibling can keep a row, never the confidence claim.
  const label = new RegExp("^(?:" + identity.split(" ").join("[ ._-]*") + "[ ._-]*)?" +
    parts.join("[ ._-]*") + "(?=$| )");
  return { series, model, query: q, confirms(text, title = false) {
    const normal = fold(text).trim();
    if (title && normal === q) return true;
    const match = label.exec(normal);
    if (!match) return false;
    const rest = normal.slice(match[0].length).trim();
    if (!rest) return true;
    // A separate single letter or number may extend the printed model.
    return title && /^[a-z]{2,}(?: +[a-z]{2,})*$/.test(rest) &&
      !ambiguousContext(rest) && discovery.productSearchText(normal);
  }, hasReference(row) {
    return named && row != null && [row.title, row.name, row.canonical_title].some(text =>
      typeof text === "string" && (text.length > 512 || named.test(fold(text))));
  }, supports(text, allowName) {
    const normal = fold(text);
    return model.test(normal) || (suffix && suffix.test(normal)) || (short && short.test(normal)) ||
      (!allowName && sibling.test(normal) && series.test(normal)) ||
      (allowName && words(normal).some(word => names.has(word)));
  } };
}

// Read only the seller's product evidence. A query echoed in a ranking
// explanation is not evidence. Unknown or oversized records keep their place.
const fields = ["title", "name", "canonical_title", "brand", "vendor", "merchant_name", "store_name", "seller_name",
  "model", "sku", "mpn", "category", "canonical_category", "category_path", "product_type", "tags",
  "description", "summary", "snippet", "attributes", "options", "listed_options", "variants", "offers",
  "external_product_id", "platform_product_id", "source_product_id", "electronics_meta", "model_number",
  "variant_attributes", "selected_options", "visible_option_labels", "compatibility", "recalled_listing",
  "canonical_url", "destination_url", "external_url", "url", "product_url"];

// Price and promotion records nested under transport offers can be much
// deeper than the product itself. They neither identify a model nor make
// the seller's product evidence incomplete.
const commercial = new Set(["payment_offer_summary", "payment_offer_evidence", "payment_offer_badges",
  "incentives", "promotions", "pricing"]);

// Only the separate confidence pass checks denials. A denial may lower
// confidence, never remove a retained product or one of its options.
function unsupportedSeed(row, evidence, deniesCompatibility = null) {
  const acceptName = !deniesCompatibility;
  const seed = (row?.source === "external_seed" && row.platform === "external") ||
    (row?.source === "canonical_chain" && row.platform === "external_seed");
  if (!seed || typeof row.title !== "string" || row.title.length > 512) return false;
  // A short or mixed-script title can explicitly mention a model too.
  // Keep the listing, but never let another field turn a denied or
  // extended identifier in the title into evidence of a good match.
  const mentions = !acceptName && evidence.model.test(fold(row.title));
  const uncertainTitle = !mentions && (!/[a-z]{3}/i.test(row.title) ||
      /[^\p{sc=Latin}\p{M}\p{N}\p{P}\p{S}\s]/u.test(row.title));
  if (acceptName && uncertainTitle) return false;
  let confirmed = mentions && evidence.confirms(row.title, true);
  if (mentions && !confirmed) return true;
  // A truncated option list cannot exclude a model. Withhold only when
  // the parent names a different brand and all visible evidence is unrelated.
  const incomplete = row.variants_incomplete || row.offers_incomplete ||
    [row.variant_count, row.variants_count].some(n => n > (row.variants?.length ?? 0)) ||
    [row.offer_count, row.offers_count].some(n => n > (row.offers?.length ?? 0));
  if (acceptName && incomplete && (typeof row.brand !== "string" || !/^[a-z][a-z .-]{2,48}$/i.test(row.brand))) return false;
  const allowName = acceptName && (incomplete || !evidence.series?.test(fold(row.title)));
  let visits = 512, chars = 32768;
  // A positive model field cannot end the inspection. A later seller
  // description or nested offer may contradict that very same identifier.
  let denied = false;
  function possible(value, depth, offer = false, keyName = "", compatibility = false) {
    if (--visits < 0 || depth > 6) return true;
    if (typeof value === "string") {
      if ((chars -= value.length) < 0) return true;
      if (acceptName) return evidence.supports(value, allowName);
      const text = fold(value);
      if (keyName === "model" || keyName === "model_number") {
        if (evidence.confirms(value)) confirmed = true;
        else if (text.trim()) denied = true;
      } else if (depth === 0 && keyName === "product_type") {
        if (deniesCompatibility(text, evidence.query, keyName, fold(row.title).trim() === evidence.query)) denied = true;
      } else if (keyName === "title" || keyName === "name" || keyName === "canonical_title" ||
          keyName === "description" || keyName === "snippet" || keyName === "summary" || compatibility) {
        // A seller can mention the code in prose in any language. A plain
        // identifier or affirmative label is the only unambiguous form.
        const productName = depth === 0 && (keyName === "title" || keyName === "name" || keyName === "canonical_title");
        if (deniesCompatibility(text, productName ? evidence.query : null, keyName) ||
            (evidence.model.test(text) && !evidence.confirms(value, true))) denied = true;
      }
      return false;
    }
    if (compatibility && value === false) denied = true;
    if (!value || typeof value !== "object") return false;
    for (const key in value) {
      if (!Object.hasOwn(value, key) || key === "pivota" || (offer && depth === 1 && commercial.has(key))) continue;
      if (possible(value[key], depth + 1, offer, key, compatibility || key === "compatibility")) return true;
    }
    return false;
  }
  const details = row.attributes?.pivota;
  const kept = possible(details?.compat, 0, false, "", true) || possible(details?.visible_option_labels, 0) ||
    fields.some(field => possible(row[field], 0, field === "offers", field, field === "compatibility"));
  // Missing options prevent deciding by absence, but cannot erase
  // a conflict in the visible evidence.
  return acceptName ? !kept : denied || (!uncertainTitle && !incomplete && !kept && !confirmed);
}

// Applied to the hosted response only, after the original primary has
// determined the wait budget, scope, safety, deduplication and page. Never
// mutate a cached page or a provider row. Keep every real continuation.
export function guardHostedModels(value, query, duplicate, deniesCompatibility) {
  const decision = value.metadata?.search_decision;
  if (!value.products?.length || value.products.length > 50 || value.status !== "success" || value.success !== true ||
      value.data || value.counts || value.note || value.message || value.messages?.length || value.follow_up_questions?.length ||
      value.affiliate_catalog_results?.length || decision?.catalog_match || value.metadata?.discovery ||
      (value.intent?.primary_domain && value.intent.primary_domain !== "other")) return value;
  const evidence = modelEvidence(query);
  if (!evidence) return value;
  const products = value.products.some(evidence.hasReference) ? value.products :
    value.products.filter(row => !unsupportedSeed(row, evidence) || duplicate(row));
  if (products.length === value.products.length) {
    // A name or a deduplication win can justify keeping a listing without
    // supporting the primary page's positive model claim. Abstain if any
    // row carries model evidence or could not be fully inspected.
    if (value.has_good_match !== true || typeof deniesCompatibility !== "function" ||
        !products.every(row => unsupportedSeed(row, evidence, deniesCompatibility))) return value;
    const out = { ...value, note: "The requested model is unconfirmed in the primary listings. Check compatibility before recommending." };
    for (const key of ["has_good_match", "match_confidence", "match_tier", "reply", "assistant_text", "assistant_message"]) delete out[key];
    return out;
  }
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
