// Compare the already projected, deduplicated list with a conservative alternative.
// No provider calls, no product rewriting, and no claim about price, availability or
// the buyer's choice. These are suggestions. An exact option is still proven elsewhere.
import subject from "../../src/services/catalogSubject.js";

const normalize = text => typeof text === "string"
  ? text.normalize("NFKC").toLowerCase().replace(/\p{Dash_Punctuation}/gu, "-") : "";
const terms = text => text.match(/[\p{L}\p{M}\p{N}]+(?:[./]\p{N}+)?[%+]?/gu) || [];

// Bound work across the whole request, before and after Unicode expansion.
// Never classify a truncated field as negative evidence. Stop the experiment.
function withinBudget(items, code) {
  let units = 0, tokens = 0;
  const fits = s => {
    if (typeof s !== "string" || s.length > 512) return false;
    const normalized = normalize(s);
    units += Math.max(s.length, normalized.length);
    if (units > 8192 || normalized.length > 512) return false;
    tokens += terms(normalized).length;
    return tokens <= 1024;
  };
  return items.every(item => fits(item.title) && (!code || item.catalog_variants == null ||
    (Array.isArray(item.catalog_variants) && item.catalog_variants.length <= 20 &&
      item.catalog_variants.every(v => fits(v.title || "")))));
}

// An unusual mixed identifier is stronger evidence than a bare number, unit,
// shade or short abbreviation. Require whole components, never a substring.
// Single alphabetic names, ordinary quantities and ambiguous codes remain
// the provider's decision. A model can be printed with spaces or hyphens.
function modelOf(text) {
  const tokens = text.match(/[\p{L}\p{N}]+(?:[-./][\p{L}\p{N}]+)*[%+]?/gu) || [];
  const codes = tokens.filter(s => {
    if (s.length > 32 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)?$/.test(s) ||
        /^(?:size|eu|uk|us|spf)-?\d/.test(s) ||
        /\d(?:[mk]?g|gsm|[mc]?m|m?l|oz|[tgmk]b|mah|hz|[kvw]|packs?|pcs?)(?:-|$)/.test(s)) return false;
    const letters = s.replace(/[^a-z]/g, "").length;
    const digits = s.replace(/[^0-9]/g, "").length;
    if (letters < 3 || digits < 2 || letters + digits < 6) return false;
    // A model with two components often interleaves letters and digits.
    // A separator between a plain word and a plain quantity is ambiguous.
    // Even ZXCV-7455 as input stays with the provider, like silent-600.
    // When the query is unambiguous, accept either spelling in a listing.
    if (s.includes("-")) return s.split("-").some(part => /[a-z]/.test(part) && /\d/.test(part));
    return letters + digits >= 7 && /\d{3}/.test(s);
  });
  return codes.length === 1 ? codes[0].replace("-", "") : null;
}

function hasCode(text, code) {
  // Do not accept a prefix of a longer model, e.g. a Pro or decimal suffix.
  const words = normalize(text).split(/\s+/u);
  return words.some((_, start) => {
    let part = "";
    for (let i = start; i < words.length && i < start + 5; i++) {
      const word = words[i].replace(/^[("']+|[)"',;:]+$/g, "");
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(word)) break;
      part += word.replaceAll("-", "");
      if (part === code) return true;
      if (!code.startsWith(part)) break;
    }
    return false;
  });
}

export function deniesCompatibility(name, query, field, exactTitle = false) {
  if (/\b(?:not|no|non|without|except|excluding|incompatible)\b/u.test(name)) return true;
  // A seller can print the device's model on a part, or offer the device
  // when the buyer wants the part. Only a product name can establish both
  // directions. A seller's broad taxonomy need not repeat a requested part.
  // The shared subject checks are English only. An English word absent
  // from a translated label cannot contradict the requested item.
  if (!query || name.length > 512 || query.length > 512 ||
      /[^\p{sc=Latin}\p{M}\p{N}\p{P}\p{S}\s]/u.test(query + name)) return false;
  // The entire requested item must precede a bundle. A case with a
  // strap is still a case, even though the model number is the same.
  if (field === "title" && name.startsWith(query + " with ")) return false;
  const requested = terms(query);
  // A broad category alone cannot contradict an exact product title.
  // Specific parts in that same category are still inspected.
  const printed = field === "product_type" && exactTitle
    ? terms(name).filter(w => !subject.same(w, "accessory")) : terms(name);
  return otherAccessory(requested, printed) ||
    (field === "title" && subject.accessoryOnly(printed, requested));
}

function otherAccessory(words, title) {
  return subject.accessoryOnly(words, title) || title.some((w, i) => subject.accessory.test(w) &&
    title[i-1] !== "with" && !words.some(q => subject.same(w, q)));
}

function conflict(words, name) {
  const title = terms(name);
  if (otherAccessory(words, title)) return true;
  if (deniesCompatibility(name)) return true;
  if (title.some((w, i) => w === "free" && title[i+1] !== "shipping") && !words.includes("free")) return true;
  // The query may describe the target of an accessory rather than the item.
  const split = title.indexOf("for");
  return split > 0 && !words.includes("for") &&
    !title.slice(0, split).some(w => words.some(q => subject.same(w, q)));
}

function mentions(words, item, code) {
  // Neither brand alone, URL fragments nor suppressed variants are evidence.
  if (conflict(words, normalize(item.title))) return false;
  return hasCode(item.title, code) ||
    item.catalog_variants?.slice(0, 20).some(v => !conflict(words, normalize(v.title)) && hasCode(v.title, code));
}

function supports(words, item) {
  if (item.requested_option_confirmed === false) return false;
  const name = normalize(item.title);
  const title = terms(name);
  if (conflict(words, name)) return false;
  // Require evidence for every word before *promoting* a listing. Lack of
  // lexical overlap alone never removes translated listings or synonyms.
  const remaining = [...title];
  return words.every(word => {
    const i = remaining.findIndex(candidate => subject.same(word, candidate));
    if (i < 0) return false;
    remaining.splice(i, 1);
    return true;
  });
}

function compareTitles(query, items) {
  if (!Array.isArray(items) || !items.length || items.length > 20) return null;
  if (typeof query !== "string" || query.length > 512) return null;
  const text = normalize(query);
  if (!text || text.length > 512 || /\b(?:no|non|not|without|except|excluding|instead|avoid)\b|(?:^|\s)-[\p{L}\p{N}]/u.test(text)) return null;
  const words = terms(text);
  if (!words.length || words.length > 16) return null;
  if (items.some(item => item.matched_shopify_variant_id || item.observed_shopify_variant_id)) return null;
  const code = modelOf(text);
  if (!withinBudget(items, code)) return null;
  const eligible = code ? items.filter(item => mentions(words, item, code)) : items;
  // Lift only one supported title, maintaining the relative order of the
  // other items. An explicitly resolved option takes precedence.
  if (words.length < 2) return eligible;
  const pos = eligible.findIndex(item => supports(words, item));
  if (pos <= 0) return eligible;
  return [eligible[pos], ...eligible.slice(0, pos), ...eligible.slice(pos + 1)];
}

export function rankHostedSuggestions(query, items) {
  return compareTitles(query, items) ?? items;
}

// Deliberately shadow only. Even a bad or unexpected listing must be unable
// to change the answer. The only log output is bounded counts and a boolean.
export function relevanceShadow(query, items) {
  try {
    const candidate = compareTitles(query, items);
    if (!candidate) return { skipped: true };
    return {
      would_withhold: items.length - candidate.length,
      top_changed: candidate[0] !== items[0],
      entering_top_three: candidate.slice(0, 3).filter(row => !items.slice(0, 3).includes(row)).length,
    };
  } catch {
    return { unavailable: true };
  }
}
