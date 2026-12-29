// Listing relevance for broad searches only. No price/stock authority, option
// selection, merchant read priority, or change to the primary result contract.
import subject from "../../src/services/catalogSubject.js";
import catalog from "../../src/services/catalogDiscovery.js";
import { discoveryEvidence } from "./catalogOptionProof.js";
import { ambiguousContext } from "./hostedPrimaryModel.js";
import { privateRetrievalFields } from "./hostedSearchAccuracy.js";

const excluded = /\b(?:unsuitable|incompatible|not|no|without|non|excluding|except|instead|avoid|vs|versus|or|compare|free of|replacement|refill|compatible|inspired|alternative|dupe|sample|replica|imitation|faux)\b/;
const accessory = /^(?:kits?|bundles?|holders?|organizers?|brush(?:es)?|applicators?|removers?|pouches|pouch|charms?|stickers?|decals?|stands?|straps?|laces?|insoles?|protectors?|cleaners?|liners?|cases?|covers?|refills?|sleeves?|mounts?|scoops?|containers?)$/;
const color = /^(?:black|blue|brown|burgundy|clear|coral|gold|green|grey|gray|ivory|mauve|navy|nude|orange|pink|purple|red|silver|white|yellow)$/;
const material = /^(?:leather|linen|silk|cotton|wool|steel|ceramic|polyester|nylon|denim|velvet|suede|cashmere)$/;
const gender = /^(?:man|woman|kid|boy|girl)$/;
const conflicts = [
  { name: /^(?:color|colour|shade)$/, terms: color },
  { name: /^material$/, terms: material },
  { name: /^gender$/, terms: gender },
  { name: /^(?:finish|texture)$/, terms: /^(?:matte|glossy|satin|shimmer|metallic)$/ },
  { name: /^(?:shade|undertone)$/, terms: /^(?:cool|warm|neutral)$/ },
];

function words(value) {
  if (typeof value !== "string" || value.length > 300 || /\p{C}/u.test(value)) return [];
  return value.toLowerCase().replace(/\b(women|men|kid|child|baby)['’]?s\b/g, "$1")
    .replace(/\b(?:women|ladies)\b/g, "woman").replace(/\bmen\b/g, "man")
    .replace(/\bmoisturiser/g, "moisturizer").replace(/\bhooded sweatshirt(s?)\b/g, "hoodie$1")
    .replace(/\btee shirts?\b/g, "t shirt").replace(/\bwaisted\b/g, "waist")
    .replace(/\bfacial oil(s?)\b/g, "face oil$1").replace(/\bface cream(s?)\b/g, "moisturizer$1")
    .replace(/\b(?:dehydrated skin|dehydration)\b/g, "dehydration")
    .replace(/\b(?:oily skin|oil control)\b/g, "oilcontrol")
    .replace(/\b(?:hydration|hydrating)\b/g, "hydrating")
    .replace(/\b(?:dry|sensitive|combination) skin\b/g, s => s.split(" ")[0])
    .replace(/\bgrey\b/g, "gray").replace(/\blong[- ]?wear(?:ing)?\b/g, "long lasting")
    .replace(/\b(?:deep|dark) (?:skin tones?|complexions?)\b/g, "dark skin")
    .replace(/\b(?:without (?:a )?white cast|white cast free|no white cast)\b/g, "nowhitecast")
    .match(/[\p{L}\p{M}\p{N}]+/gu) || [];
}

function containsAll(required, tokens) {
  const rest = tokens.slice();
  for (const term of required) {
    const at = rest.findIndex(word => subject.same(term, word));
    if (at < 0) return false;
    rest.splice(at, 1);
  }
  return true;
}

// No language inference, translation or word extraction. A name must
// survive as a whole, including any measurement in its original position.
// Fold ASCII width only. Compatibility folding can turn m² into m2.
const measurement = /(?:[1-9]\d{0,3}(?:\.\d{1,2})?|0\.(?:[1-9]\d?|0[1-9])) *(?:m[lL]|mm|cm|kg|oz|g|m|[lL])/;
function nativeName(value) {
  if (typeof value !== "string" || value.length > 200 || /\p{C}/u.test(value)) return null;
  const text = value.normalize("NFC").replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .trim().replace(/[ 　]+/g, " ");
  const size = text.match(measurement)?.[0];
  const prose = size ? text.replace(size, "") : text;
  // An extra digit, unit, model token, separator or range fails the
  // entire test. Never join numeric runs by deleting spaces.
  const spaced = /^[가-힣 ]+$/u.test(prose);
  if (!spaced && !/^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー ]+$/u.test(prose)) return null;
  const letters = prose.replace(/ /g, "");
  if ([...letters.replace(/ー/g, "")].length < 2) return null;
  const amount = size?.replace(" ", "").toLowerCase();
  const name = size ? text.replace(size, amount) : text;
  // Preserve Korean word boundaries. Spaces in Han and kana titles
  // are optional. Neither path changes the order of the characters.
  return { name: spaced ? name : name.replace(/ /g, ""), letters, prose, amount, original: value };
}

function nativeListing(requested, title, option, raw) {
  if (option.title !== raw.title) return false;
  // An unrequested trailing measurement may describe the item. Any
  // other continuation could instead be a part or accessory.
  if (title.name !== requested.name) {
    if (requested.amount || !title.amount || !title.name.endsWith(title.amount) ||
        title.name.slice(0, -title.amount.length).trim() !== requested.name) return false;
  }
  // Never infer what an independent option sells. Accept the placeholder,
  // the repeated full title or the very same explicitly labelled size.
  const fields = raw.options || [];
  if (option.title === "Default Title" || option.title === title.original) {
    return !fields.length || (fields.length === 1 && fields[0].name === "Title" && fields[0].label === option.title);
  }
  return !!title.amount && fields.length === 1 && /^(?:size|volume|capacity)$/i.test(fields[0].name) &&
    fields[0].label === option.title && option.title.match(measurement)?.[0] === option.title &&
    option.title.replace(/ +/g, "").toLowerCase() === title.amount;
}

function conflictingAmount(requested, title) {
  if (!requested.amount || !title?.amount) return false;
  const unit = amount => amount.replace(/^[0-9.]+/, "");
  return unit(requested.amount) === unit(title.amount) &&
    parseFloat(requested.amount) !== parseFloat(title.amount);
}

// Never use a variant, brand, or description to establish the thing being
// sold. The suffix after "for" can instead name what the accessory fits.
function request(query) {
  if (!catalog.productSearchText(query) || query.length > 120) return null;
  if (!/^[a-zA-Z'’ -]{3,120}$/.test(query)) {
    const native = nativeName(query);
    if (!native || privateRetrievalFields(query) || ambiguousContext(native.prose) ||
        /不[带帶附]|없/u.test(native.letters)) return null;
    return { native };
  }
  if (/(?:^| )-|-(?: |$)/.test(query)) return null;
  const tokens = words(query);
  if (!tokens.length || tokens.length > 10 || excluded.test(tokens.join(" ")) ||
      tokens.some(w => /^(?:and|but|only|under|over|cheapest|cheaper|between|plus|minus|free)$/.test(w))) return null;
  const split = tokens.findIndex(w => w === "for" || w === "with");
  const head = split < 0 ? tokens : tokens.slice(0, split);
  if (!head.length || split === tokens.length - 1) return null;
  const required = tokens.filter(w => w !== "for" && w !== "with");
  // Three or more unexplained terms can be a product name, even
  // when the supplier omits its brand. Leave them to exact comparison.
  // Count the head only. A "for" clause can hold a longer use case.
  const descriptors = /^(?:long|lasting|waterproof|stainless|high|waist|low|rise|cast|iron|liquid|tinted|shimmer|ribbed|wireless|usb|throw|lightweight|oversized|organic|scented|whole|bean|miniature)$/;
  const unclassified = head.filter(w => !descriptors.test(w) && !conflicts.some(axis => axis.terms.test(w)));
  if (unclassified.length > 2) return null;
  // Shades and textures can follow a product noun, e.g. "blush rose".
  const noun = head.find(w => /^(?:concealers?|foundations?|blush(?:es)?|lipsticks?|eyeliners?|eyeshadows?)$/.test(w)) || head.at(-1);
  if (color.test(noun) || material.test(noun) || gender.test(noun)) return null;
  const axes = conflicts.map(axis => ({ ...axis, asked: required.filter(w => axis.terms.test(w)) }))
    .filter(axis => axis.asked.length);
  return { required, noun, axes, clause: split >= 0 ? tokens.slice(split) : null };
}

// "For" can specify a different recipient. Preserve the relationship and
// the whole qualifier. A single gerund can name a use such as hiking.
function qualifierFits(clause, terms, split, primary = false) {
  if (split < 0) return true;
  if (clause) return terms.length === split + clause.length &&
    clause.every((word, i) => subject.same(word, terms[split + i]));
  // Give an existing primary item the benefit of ambiguous extras.
  // Those same extras cannot earn a supplemental promotion.
  if (primary && terms[split] === "with" && !terms.includes("for")) return true;
  return terms[split] === "for" && terms.length === split + 2 && /^[a-z]{3,}ing$/.test(terms[split + 1]);
}

// A capacity on a different variant cannot establish that the displayed
// option is a vessel. Reject measurements of compatible items or parts.
function hasCapacity(option) {
  return option?.options?.some(field =>
    /^(?:size|volume|capacity)$/i.test(field.name.trim()) &&
    /^[1-9]\d{0,3}(?:\.\d{1,2})?\s*(?:ml|(?:fl\.?\s*)?oz)$/i.test(field.label.trim()));
}

// Only consume a complete, recognized suffix of the product being sold.
// Retain the original title for attribute, conflict and option checks.
function itemPhrase({ noun, clause, required }, title, option) {
  const split = title.findIndex(w => w === "with" || w === "for");
  const head = split < 0 ? title : title.slice(0, split);
  const at = head.findLastIndex(w => subject.same(w, noun));
  if (at < 0 || at === title.length - 1) return title;
  const tail = title.slice(at + 1);
  const suffix = tail.join(" ");
  const item = title.slice(0, at + 1);
  if (subject.same(noun, "lipstick") && tail.length === 2 && color.test(tail[0]) &&
      required.includes(tail[0]) && /^(?:potion|dream|haze|glow|mist)$/.test(tail[1])) {
    return [...item, tail[0]];
  }
  // A capacity followed by a surface finish still describes the vessel.
  if (subject.same(noun, "mug") &&
      /^[1-9]\d{0,3} ?(?:ml|oz|fl oz)(?: (?:flecked|speckled|glazed|matte|glossy))?$/.test(suffix)) return item;
  if (subject.same(noun, "mask") && title[at - 1] === "sheet" &&
      /^(?:exosomes?|collagen|ceramide|peptide|niacinamide|hyaluronic acid) for /.test(suffix)) {
    return [...item, ...tail.slice(tail.indexOf("for"))];
  }
  if (clause) {
    // A joint family/adult audience includes adults. Accept only explicit
    // game metadata after it, never an arbitrary continuation or accessory.
    if (subject.same(noun, "game") && title[at - 1] === "board" && clause.join(" ") === "for adults" &&
        /^for (?:famil(?:y|ies) and adults|adults and famil(?:y|ies))(?: \d{1,2} \d{1,2} players? ages? (?:[1-9]|1[0-8])(?: [a-z]+ games)?)?$/.test(suffix)) {
      return [...item, ...clause];
    }
    return title;
  }
  // A mug sold with a lid needs independent volume evidence. The only
  // optional continuation is a drinkware category and a short item code.
  if (subject.same(noun, "mug") && hasCapacity(option) &&
      /^with (?:straw |sip |travel )?lid(?: (?:(?:home|office|travel) ){0,3}drinkware(?: [a-z]{1,4}\d{1,5})?)?$/.test(suffix)) return item;
  // Require "with" and a metal specification. "Watch bracelet" on
  // its own names a part and must never qualify as a watch.
  if (subject.same(noun, "watch") &&
      /^with (?:(?:silver|gold|black|rose gold) )?(?:stainless steel|titanium|steel) bracelet$/.test(suffix)) return item;
  return title;
}

function titleSupports(requested, title, primary = false, option) {
  const { required, noun, axes, clause } = requested;
  const label = title.join(" ");
  if (axes.some(({ terms, asked }) => title.some(w => terms.test(w)) && !containsAll(asked, title))) return false;
  const extra = title.filter(w => !required.some(q => subject.same(q, w)));
  if (excluded.test(label) || extra.some(w => accessory.test(w) || w === "free")) return false;
  // Distinguish ingredient and format mentions from the product being sold.
  if (required.includes("protein") && required.includes("powder") &&
      (!/\bprotein powders?\b/.test(label) || /\b(?:hair|mask|cream|conditioner|shampoo|serum|skin|ready to drink)\b/.test(label))) return false;
  if (subject.same(noun, "tea")) {
    if (/\b(?:mask|skin|cleanser|extract|serum|toner|cream|perfume|soap|lotion|oil|scent|balm)\b/.test(label)) return false;
    // Keep the packaged form only for the entire requested phrase in
    // order. A general bag suffix would mistake accessories for products.
    if (title.at(-1) === "bags" && title.length === required.length + 1 &&
        required.at(-1) === noun && required.every((term, i) => term === title[i])) return true;
  }
  if (subject.same(noun, "oil") && /\b(?:cleanser|cleansing|wash)\b/.test(label)) return false;
  // A title may repeat the entire query as a modifier of a different
  // item. Require the requested noun to finish the item phrase. A trailing
  // option such as a color can follow it, but an unexplained noun cannot.
  const phrase = itemPhrase(requested, title, option);
  const split = phrase.findIndex(w => w === "for" || w === "with");
  if (!qualifierFits(clause, phrase, split, primary)) return false;
  const sold = split < 0 ? phrase : phrase.slice(0, split);
  if (!sold.length || subject.accessoryOnly(required, sold)) return false;
  let end = sold.length;
  while (end > 1 && !subject.same(noun, sold[end - 1]) &&
      conflicts.some(axis => axis.terms.test(sold[end - 1]))) end--;
  if (subject.same(noun, sold[end - 1])) return true;
  if (!primary) return false;
  const at = sold.slice(0, end).findLastIndex(word => subject.same(noun, word));
  return at >= 0 && /^(?:size )?(?:x{0,4}[sml]|small|medium|large|\d+(?: ?(?:ml|l|fl oz|oz|g|kg|cm|mm|in))?)$/.test(
    sold.slice(at + 1, end).join(" "));
}

// Only tokens from ONE displayed option may complement the title. A
// contradictory value on a color/material axis outweighs the parent title.
// A parent title with extra product details is weaker evidence than a
// literal item name. An independent option must describe a whole item,
// a simple attribute, a quantity or a measurement. Do not guess what an
// unfamiliar option sells just because its parent is a plausible match.
function describesItem(tokens, requested, title) {
  const label = tokens.join(" ");
  if (label === "default title") return true;
  if (tokens.length === 1 && subject.same(requested.noun, tokens[0])) return true;
  if (tokens.length && tokens.every(w => conflicts.some(axis => axis.terms.test(w)))) return true;
  if (tokens.length === 1 && title.includes(tokens[0]) && /^(?:flecked|speckled|glazed)$/.test(label)) return true;
  return /^\d{1,4}(?: \d{1,2})? ?(?:ml|fl oz|oz|g|kg|pcs?|pieces?|pack|count|players?|min|minutes?)?$/.test(label);
}

function supportsOption(requested, title, row, option, raw) {
  const { required } = requested;
  if (option.catalog_available !== true || option.catalog_list_price?.currency !== "USD" ||
      !(option.catalog_list_price.amount_minor > 0) || raw.url !== option.product_url ||
      (raw.source_id ?? raw.id) !== option.shopify_variant_id ||
      (row.matched_shopify_variant_id && row.matched_shopify_variant_id !== option.shopify_variant_id)) return false;
  if (requested.native) return nativeListing(requested.native, title, option, raw);
  const label = words(option.title);
  if (option.title && !label.length) return false;
  // The adapter can repeat the entire product title on its sole option.
  // An independent option label still needs its own qualifier check.
  const phrase = itemPhrase(requested, title, raw);
  const choices = (raw.options || []).map(field => words(field.label));
  if (option.title && option.title !== row.title) choices.push(label);
  for (const value of choices) {
    // An "only" restriction can exclude the parent even without "with".
    // Keep an explicit whole-item option such as "Mug only".
    if (value.includes("only")) {
      if (value.length !== 2 || value[1] !== "only" || !subject.same(requested.noun, value[0])) return false;
      continue;
    }
    // A literal title can still offer a part as a separate variant.
    // Do not infer a whole product from a band, gasket or expansion.
    if ((phrase !== title || ["watch", "mug", "game"].some(noun => subject.same(requested.noun, noun))) &&
        !describesItem(value, requested, title)) return false;
    if (excluded.test(value.join(" ")) ||
        !qualifierFits(requested.clause, value, value.findIndex(w => w === "for" || w === "with"))) return false;
  }
  for (const { terms, name, asked } of requested.axes) {
    if (label.some(w => terms.test(w)) && !containsAll(asked, label)) return false;
    for (const field of raw.options || []) {
      if (name.test(field.name.trim().toLowerCase()) && !containsAll(asked, words(field.label))) return false;
    }
  }
  return containsAll(required, [...title, ...label]);
}

// Built for one response, before any store checks. The set is keyed by
// projected object identity. Neither client input nor JSON can create a hit.
export function discoveryMatches(query) {
  const requested = request(query);
  if (!requested) return null;
  const matches = new WeakSet();
  return {
    observe(row, product, visible) {
      if (row.title !== product.title || row.requested_option_confirmed === false ||
          row.catalog_available === false || row.variant_coverage === "unknown") return;
      const title = requested.native ? nativeName(row.title) : words(row.title);
      if (!title) return;
      if (visible.some((raw, i) => discoveryEvidence(product, raw) &&
          (requested.native || titleSupports(requested, title, false, raw)) &&
          supportsOption(requested, title, row, row.catalog_variants[i], raw))) matches.add(row);
    },
    compare(primary, rows) {
      const index = rows.findIndex(row => matches.has(row));
      if (index < 0 || (index && rows[0].matched_shopify_variant_id) || primary.length > 50 || rows.length > 10 ||
          catalog.specificProductText(query, [...primary, ...rows].map(row => row?.brand).filter(Boolean))) return null;
      // A relevant primary card is already visible. Resolve ties in its
      // favor. Do not imply a primary offer is available for purchase.
      let keepPrimaryPriority = false;
      if (primary.some(row => {
        if (requested.native) {
          const printed = nativeName(row?.title);
          if (conflictingAmount(requested.native, printed)) return false;
          // A longer compound starting with the name could be packaging
          // or a part. Order the supplier list by a complete literal match
          // but withhold cross-source advice on this ambiguous primary.
          if (printed && !printed.amount && !requested.native.amount &&
              printed.name !== requested.native.name && printed.name.startsWith(requested.native.name) &&
              nativeName(rows[index].title)?.name === requested.native.name) {
            keepPrimaryPriority = true;
            return false;
          }
          // Give a potentially relevant primary the benefit of extra
          // wording, different spacing or a different modifier order.
          const label = words(row?.title).join("").normalize("NFC");
          return [...requested.native.letters].every(c => label.includes(c));
        }
        const title = words(row?.title);
        return titleSupports(requested, title, true) && containsAll(requested.required, title);
      })) return null;
      const ordered = index ? [rows[index], ...rows.slice(0, index), ...rows.slice(index + 1)] : rows;
      if (keepPrimaryPriority) return index ? { ordered, note: "" } : null;
      return { ordered, note: "Compare shopify_catalog_results row 1 first (counting from 1). Listing wording only. " +
        "Option coverage may be incomplete. Check the requested attributes, price and stock. No option is selected." };
    },
  };
}
