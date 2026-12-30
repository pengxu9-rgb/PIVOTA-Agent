// This is a comparison of the two final, visible lists. It cannot select an
// option, suppress a result, mint a price, change a page or initiate a read.
import identity from "../../src/services/catalogOfferIdentity.js";
import discovery from "../../src/services/catalogDiscovery.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import { titleCandidate } from "./hostedTitleCandidate.js";
import { provenId, readableOptions, rankEvidenceIntact, rankingHold, stockConflict } from "./catalogOptionProof.js";

// Keep order, multiplicity, decimal points and model suffixes. A prefix,
// a set of overlapping words or a translation guessed here cannot win.
function name(value) {
  if (typeof value !== "string" || value.length > 200 || /\p{C}/u.test(value)) return "";
  const text = value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ").replace(/\p{Pd}/gu, "-");
  if (!text || text.length > 200 || !/^[\p{L}\p{M}\p{N} .-]+$/u.test(text) ||
      /(?<!\d)\.|\.(?!\d)|(?:^| )-|-(?: |$)/u.test(text)) return "";
  return text.replace(/([a-z])-(?=\d)/g, "$1").replace(/(\d) (?=(?:mm|cm|m|ml|l|g|kg|oz)\b)/g, "$1");
}

function held(row) {
  if (!row || live.searchCardHeld(row)) return true;
  const trust = row.commerce_verification;
  if (trust?.required || trust?.price_trusted === false || trust?.availability_trusted === false ||
      row.current_own_offer_status === "unavailable" ||
      row.suppressed_at || row.suppression_reason || row.excluded_by_admission_id || row.serving_eligible === false) return true;
  try {
    const read = row.live_read;
    if ((read !== undefined || Object.hasOwn(row, "live_read")) && stockConflict(read, { liveRead: true })) return true;
    return stockConflict(row);
  } catch {
    // Unreadable inventory cannot support a lead.
    return true;
  }
}

// A variant label may disprove a complete title. It never supplies missing
// product words. "Default Title" is Shopify's placeholder for no option.
function agrees(query, label, model = false) {
  if (label == null || label === "") return true;
  const text = name(label);
  if (!text || text === "default title") return !!text && !model;
  const start = (" " + query + " ").indexOf(" " + text + " ");
  // A model inside a longer phrase may omit a suffix. Require a complete
  // ending (as in "part for model") before recommending a numeric model.
  // Explicit measurements and counts still use the ordinary comparison.
  if (start < 0) return false;
  if (!model || !/\p{N}/u.test(query)) return true;
  return /\p{N}/u.test(text) && start + text.length === query.length;
}

// Sellers can omit the option axis or use arbitrary names. An untyped
// numeric label could be a shortened model even on an exact parent title.
function optionAgrees(query, value, measurements) {
  const label = name(value);
  return agrees(query, value, /\p{N}/u.test(label) && !measurements?.has(label));
}

// The public label may hide conflicting structured values. Record one
// boolean while both are visible, never the raw options or query. Only
// intact observations qualify. The symbol survives the store-check copy
// but cannot be supplied or recovered over JSON.
const observed = Symbol("hosted rank evidence");
export function observeRankOptions(row, visible, query, product, complete = false) {
  const text = name(query);
  const options = row.catalog_variants;
  if (!text || !Array.isArray(options) || !Array.isArray(visible) || !options.length ||
      options.length !== visible.length || options.length > 20 ||
      !product?.title || product.title !== row.title) return row;
  const matched = provenId(row);
  if (!matched && (options.length !== 1 || readableOptions(row).length !== 1)) return row;
  const index = matched ? options.findIndex(v => v.shopify_variant_id === row.matched_shopify_variant_id) : 0;
  const raw = visible[index], shown = options[index];
  if (!raw || !shown || !rankEvidenceIntact(product, raw) ||
      (raw.source_id ?? raw.id) !== shown.shopify_variant_id || raw.url !== shown.product_url ||
      held(raw)) return row;
  const measurements = new Set();
  for (const fields of [raw.options, raw.selected_options, raw.variant_attributes?.selected_options]) {
    if (fields == null) continue;
    if (!Array.isArray(fields) || fields.length > 8 || fields.some(o => {
      const axis = typeof o?.name === "string" ? o.name.normalize("NFKC").trim() : "";
      const label = name(o?.label ?? o?.value);
      if (!label) return true;
      // A field identifier and its display label describe the same axis.
      // Split snake case, camel case and acronym boundaries on the axis
      // alone. Never rewrite the product, query or selected value.
      const words = axis.replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
      const model = /\bmodel\b|모델|기종/iu.test(words);
      const measure = !model && axis && (/^\d+(?:\.\d+)?(?:mm|cm|m|ml|l|g|kg|oz)$/.test(label) ||
        (/^(?:year|quantity)$/i.test(axis) && /^\d+$/.test(label)));
      if (measure) measurements.add(label);
      return [o.label, o.value].some(value => !agrees(text, value,
        model || (/\p{N}/u.test(name(value)) && !(measure && name(value) === label))));
    })) return row;
  }
  const labelMatches = optionAgrees(text, raw.title, measurements);

  // One surviving variant in a seller group need not be the whole product.
  // Only carry evidence for an identified option or one intact, explicitly
  // linked variant from a complete supplier response. Neither is a selection.
  if (!complete || (!matched && product.variants?.length !== 1) ||
      (!labelMatches && raw.title !== product.title) || held(product) ||
      !agrees(text, product.model, true) || !agrees(text, raw.model, true) ||
      !optionAgrees(text, raw.variant_attributes?.title, measurements) || !agrees(text, raw.variant_attributes?.model, true) ||
      !compatible(text, { attributes: raw.attributes, visible_option_labels: raw.visible_option_labels }) ||
      !compatible(text, { attributes: product.attributes, visible_option_labels: product.visible_option_labels })) return row;
  // Both comparison modes must pass the same coverage and option checks.
  if (name(product.title) && labelMatches) row[observed] = true;
  const level = relevanceForRead(text, row, shown, matched);
  const tie = !level && readEvidence(text, row.title);
  if (level || tie || labelMatches) {
    const mark = Object.freeze({ index, level, tie, stocked: listedInStock(shown),
      title: row.title, brand: row.brand, host: row.merchant_domain,
      observedAt: row.observed_at, available: shown.catalog_available,
      parentAvailable: row.catalog_available, parentAmount: row.catalog_list_price?.amount_minor,
      parentCurrency: row.catalog_list_price?.currency,
      amount: shown.catalog_list_price?.amount_minor, currency: shown.catalog_list_price?.currency,
      id: shown.shopify_variant_id, url: shown.product_url, label: shown.title });
    if (labelMatches) row[inspection] = mark;
    if (level) row[transaction] = mark;
    else if (tie) readTies.set(row, mark);
  }
  return row;
}

const transaction = Symbol("hosted store read priority");
const inspection = Symbol("hosted title comparison");

// A mixed-script request may share a literal identifier and measurement
// with a seller's title. Use that overlap for duplicate read slots only.
// Never translate units or infer meaning, ranking or a variant from it.
const readTies = new WeakMap();
function literalSpec(text, title) {
  const script = /[\p{sc=Hangul}\p{sc=Han}\p{scx=Hiragana}\p{scx=Katakana}]+/gu;
  if (title.length > 200 || !text.match(script)) return false;
  const parts = text.replace(script, " ").trim().split(/\s+/);
  if (!parts.some(p => /^[a-z]{3,}$/.test(p)) ||
      !parts.some(p => /^\d+(?:\.\d+)?[a-z]+$/.test(p))) return false;
  // Split only at whitespace. Fractions, ranges, decimal commas and
  // hyphenated suffixes must not contribute a shorter standalone token.
  const tokens = title.normalize("NFKC").toLowerCase().split(/\s+/);
  return parts.every(p => {
    const i = tokens.indexOf(p);
    if (i < 0) return false;
    tokens.splice(i, 1);
    return true;
  });
}

// Only for allocating a repeated read. A title lacking the numeric model
// and explicitly printing a different quantity is weaker than the complete
// named model followed by specifications. Unknown units stay unknown.
function modelRead(text, title) {
  const words = text.split(" ");
  const size = /^([1-9]\d*)([a-z]{1,5})$/.exec(words.pop());
  const ids = words.filter(s => /^\d{3,8}$/.test(s));
  if (!size || ids.length !== 1 || words.length < 3 || !/^[a-z]{3,}$/.test(words[0]) ||
      !words.every(s => s === ids[0] || /^[a-z]{2,}$/.test(s))) return null;
  const printed = title.normalize("NFKC").toLowerCase().trim();
  const unit = new RegExp("\\d[^\\p{L}\\p{N}]*" + size[2] + "(?![a-z])", "gu");
  const mentioned = printed.match(unit);
  if (mentioned) {
    // Only a simple first specification after the name. A decimal, range,
    // thousands separator or another rendering of the size is ambiguous.
    const first = /^[a-z]+(?: [a-z]+)* \(?([1-9]\d*[a-z]+)(?=[,)]|$)/.exec(printed);
    if (mentioned.length === 1 && first && first[1].replace(/^\d+/, "") === size[2] &&
        first[1] !== size[0] && printed.startsWith(words[0] + " ") && !printed.includes(ids[0])) return "conflict";
    return null;
  }
  // Decline extensions, attached units, ranges and fractions. Nothing here
  // certifies the size or authorizes a rank, choice or price.
  const prefix = words.join(" ") + ", ";
  if (printed.startsWith(prefix) && /^[1-9]\d*[a-z]+(?:\s|,|$)/.test(printed.slice(prefix.length))) return "model";
  return null;
}

// A zero score by itself is not a tie. For different scripts compare the
// complete labels. Never infer product identity from a shared fragment.
// Keep no search text and never use this evidence for a ranking hint.
function readEvidence(text, title) {
  if (literalSpec(text, title)) return "spec";
  if (title.length > 200 || !discovery.productSearchText(text) || !discovery.productSearchText(title)) return null;
  if (/\p{N}/u.test(text)) return modelRead(text, title);
  return /^[\p{sc=Hangul}\p{sc=Han}\p{scx=Hiragana}\p{scx=Katakana} ]+$/u.test(text) ? "same" : null;
}

function listedInStock(option) {
  const price = option.catalog_list_price;
  return option.catalog_available === true && price?.currency === "USD" &&
    Number.isSafeInteger(price.amount_minor) && price.amount_minor > 0;
}

export function canDiversifyRead(row, replaced) {
  const mark = row?.[transaction] ?? readTies.get(row);
  const next = mark && candidate(row, mark);
  if (!next || !mark.stocked || !listedInStock(next.option)) return false;
  // A catalog observation can justify spending a check, never a stock
  // claim. Preserve a proven option over an unbound listing and do not
  // trade an exact name for word overlap or a weaker seller tie.
  if (provenId(replaced) && !provenId(row)) return false;
  const level = transactionPriority(replaced);
  if (next.level || level) return next.level === 2 || next.level === level;
  const prior = readTies.get(replaced);
  if (mark.tie === "spec" && prior?.tie !== "spec") return true;
  const current = prior && candidate(replaced, prior);
  if (!current || provenId(replaced)) return false;
  if (prior.tie === "conflict" && mark.tie === "model") return true;
  return mark.tie === "same" && prior.tie === "same" &&
    mark.title === prior.title && mark.brand === prior.brand && mark.label === prior.label;
}

// An exact name is stronger than token coverage. Coverage only allocates a
// lookup and identifies options to inspect. It cannot establish item type,
// exclusions, compatibility or the buyer's original intent after translation.
function relevanceForRead(text, row, shown, matched) {
  if (!discovery.productSearchText(text) || (!text.includes(" ") &&
      !/[\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text))) return 0;
  const title = name(row.title), brand = name(row.brand);
  const base = brand && text.startsWith(brand + " " + title) ? brand + " " + title : title;
  if (row[observed] && (base === text || (matched && base + " " + name(shown.title) === text))) return 2;
  if (row.title.length > 200 || !discovery.productSearchText(row.title)) return 0;
  const words = name(row.title.replace(/[,|:()[\]®™/]/gu, " ")).split(" ");
  const required = text.split(" ");
  if (required.length < 2) return 0;
  // Token coverage alone would accept R50 V for R50 or a different
  // measured quantity. Keep coded requests together, in order. Do not
  // infer which extra suffixes or surrounding words are harmless.
  if (/\p{N}/u.test(text) && words.join(" ") !== text) return 0;
  for (const term of required) {
    const index = words.indexOf(term);
    if (index < 0) return 0;
    words.splice(index, 1);
  }
  return 1;
}

function candidate(row, mark = row?.[transaction]) {
  const option = row?.catalog_variants?.[mark?.index];
  if (!mark || !option || !Array.isArray(row.catalog_variants) || row.catalog_variants.length > 20 ||
      row.source !== "shopify_global_catalog" || row.requested_option_confirmed === false ||
      row.variant_coverage === "unknown" || row.observed_shopify_variant_id ||
      row.title !== mark.title || row.brand !== mark.brand || row.merchant_domain !== mark.host ||
      row.observed_at !== mark.observedAt || option.catalog_available !== mark.available ||
      row.catalog_available !== mark.parentAvailable || row.catalog_list_price?.amount_minor !== mark.parentAmount ||
      row.catalog_list_price?.currency !== mark.parentCurrency ||
      option.catalog_list_price?.amount_minor !== mark.amount || option.catalog_list_price?.currency !== mark.currency ||
      row.product_url !== mark.url || option.product_url !== mark.url || option.title !== mark.label ||
      option.shopify_variant_id !== mark.id || held(row) || held(option)) return null;
  if (row.matched_shopify_variant_id) {
    if (!provenId(row) || row.matched_shopify_variant_id !== mark.id) return null;
  } else {
    const seen = readableOptions(row);
    if (row.catalog_variants.length !== 1 || seen.length !== 1 || !seen[0].number ||
        seen[0].url !== mark.url || seen[0].tracked !== mark.id) return null;
  }
  return { level: mark.level, option };
}

export function transactionPriority(row) {
  return candidate(row)?.level ?? 0;
}

// The merchant observation takes precedence. Within an exact-name tie
// prefer an option whose listed price the store also confirmed. Never
// infer a discount or rank by a price on a different seller or sibling.
function checkedScore(row, option) {
  const check = option.store_check;
  if (check?.in_stock !== true || check.currency !== "USD" || !Number.isSafeInteger(check.amount_minor) ||
      check.amount_minor <= 0 || !(Date.parse(check.checked_at) >= Date.parse(row.observed_at))) return 0;
  const price = option.catalog_list_price;
  return price?.currency === "USD" && price.amount_minor === check.amount_minor ? 4 : 3;
}

// A supplier snapshot, or a primary row with a field called store_check,
// cannot confer merchant verification. The caller owns this request's set.
export function transactionNote(query, products, shopify, verified) {
  if (!Array.isArray(products) || !Array.isArray(shopify) || products.length > 50 || shopify.length > 10) return "";
  const confirmed = [], otherExact = [], inspect = [], changed = [];
  for (const [index, row] of shopify.entries()) {
    const match = candidate(row);
    if (!match || !verified.has(match.option)) continue;
    const { store_check: check, catalog_list_price: price } = match.option;
    const score = checkedScore(row, match.option);
    if (!score) continue;
    if (match.level !== 2) inspect.push(index + 1);
    else (score === 4 ? confirmed : otherExact).push(index + 1);
    if (price?.currency === "USD" && price.amount_minor !== check.amount_minor) changed.push(index + 1);
  }
  const exact = confirmed.concat(otherExact);
  if (!exact.length && !inspect.length) return "";
  const primary = best(name(query), products, false);
  const positions = a => a.map(i => "shopify_catalog_results row " + i).join(", ");
  return ["Compare both lists against the original request first. Exclude incompatible items, accessories when not requested and wrong quantities.",
    "Store-checked in-stock options (positions start at 1).",
    exact.length ? "Inspect " + positions(exact) + " for the exact search name." : "",
    inspect.length ? "Matching words only in " + positions(inspect) + ". Verify the item type and every constraint." : "",
    primary.score ? "Compare products row " + primary.position + " for the exact name. Check its option, stock and price separately." : "",
    changed.length ? "Price changed on Shopify rows " + changed.join(", ") + ". Use the checked USD price and reconfirm." : "",
    "Only among equally relevant matches, show the store-checked option before unverified listings. Confirm buyer choice and recheck before checkout."]
    .filter(Boolean).join(" ");
}

function compatible(query, row) {
  if (![row.color, row.colour, row.size, row.material, row.shade].every(value => agrees(query, value))) return false;
  if (row.variant_attributes || row.listed_options || !optionAgrees(query, row.variant_title) || !agrees(query, row.model, true)) return false;
  if ([row.options, row.selected_options].some(fields => fields != null && (!Array.isArray(fields) || fields.length))) return false;
  return [row.visible_option_labels, row.attributes?.pivota?.visible_option_labels].every(labels =>
    labels == null || (Array.isArray(labels) && labels.length <= 8 && labels.every(label => optionAgrees(query, label))));
}

function primaryScore(query, row) {
  if (identity.conflictingVariantFacts(row) || identity.conflictingRequestFacts(query, row)) return 0;
  if (!discovery.eligibleCatalogRow(row) || !compatible(query, row) ||
      row.catalog_variants || row.store_check) return 0;
  const variants = row.variants ?? [], offers = row.offers ?? [];
  if (variants.length > 1 || offers.length > 1) return 0;
  // Title and transaction hints survive a disabled or withdrawn comparison.
  // Check each primary offer here, before its position can enter either hint.
  if (rankingHold(row, "US", "USD", ["variants", "offers"], { allowVerifiedRead: true })) return 0;
  for (const child of [...variants, ...offers]) {
    if (identity.conflictingVariantFacts(child) || identity.conflictingRequestFacts(query, child)) return 0;
    if (held(child) || rankingHold(child, "US", "USD", [], { allowVerifiedRead: true }) ||
        !compatible(query, child) || !optionAgrees(query, child.title) || !optionAgrees(query, child.name)) return 0;
  }
  // No joins to offers or variants for price and inventory.
  return row.in_stock === true && row.currency === "USD" &&
    Number.isFinite(row.price) && row.price > 0 && !row.price_is_informational ? 2 : 1;
}

function shopifyScore(query, base, row) {
  // A copied row can carry the original symbols even after its seller,
  // title or price changes. Check the same observation on both paths.
  if (!row[observed]) return 0;
  const match = candidate(row);
  if (match?.level !== 2) return 0;
  const { option } = match;
  if (base !== query && (!provenId(row) || base + " " + name(option.title) !== query)) return 0;
  if (!agrees(query, option.title)) return 0;
  if (option.store_check != null) return checkedScore(row, option);
  return listedInStock(option) ? 2 : 1;
}

function best(query, rows, shopify) {
  let score = 0, position = 0;
  for (const [index, row] of rows.entries()) {
    if (held(row) || row.requested_option_confirmed === false) continue;
    const title = name(row.title);
    if (!title) continue;
    const brand = name(row.brand);
    const base = brand && query.startsWith(brand + " " + title) ? brand + " " + title : title;
    if (base !== query && !(shopify && query.startsWith(base + " "))) continue;
    const level = shopify ? shopifyScore(query, base, row) : primaryScore(query, row);
    if (level > score) { score = level; position = index + 1; }
  }
  return { score, position };
}

export function crossSourceNote(query, products, shopify) {
  if (!Array.isArray(products) || !Array.isArray(shopify) || products.length > 50 || shopify.length > 10) return "";
  const text = name(query);
  if (!text || !discovery.productSearchText(query) || !discovery.productSearchText(text) ||
      (!text.includes(" ") && !/[\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text))) return "";
  const a = best(text, products, false), b = best(text, shopify, true);
  if (!a.score && !b.score) {
    // Weaker evidence only guides inspection after both exact comparisons
    // abstain. It never earns a merchant read or transaction preference.
    const later = titleCandidate(query, shopify, row => {
      const mark = row?.[inspection];
      const match = mark && candidate(row, mark);
      return !!match && listedInStock(match.option) &&
        (match.option.store_check == null || checkedScore(row, match.option) === 4);
    });
    return later ? "Inspect shopify_catalog_results row " + later + " first (counting from 1). " +
      "Title wording only. Check product type, exact option, price and stock against the original request." : "";
  }
  const candidates = [];
  if (a.score >= b.score) candidates.push("products row " + a.position);
  if (b.score >= a.score) candidates.push("shopify_catalog_results row " + b.position);
  return "Inspect " + candidates.join(" and ") + " first (counting from 1). "
    + "Check against the original request. No option is selected. Verify price and stock.";
}
