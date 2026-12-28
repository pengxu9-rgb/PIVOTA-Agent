// Compact allowlist projection of one product row on the native `/mcp` door (`partnerSearchAnswer.js`),
// reducing 20-product responses from ~157-160 KB down to ~15-25 KB (< 50,000 chars) for enrolled callers.

import storeLinks from "../../src/services/storeProductLink.js";

export const PARTNER_PRODUCT_FIELDS = Object.freeze([
  "product_id", "title", "brand", "merchant_id", "merchant_name",
  "price", "currency", "price_as_of", "price_may_have_changed", "price_absent_reason",
  "last_known_price", "in_stock", "availability",
  "image_url", "url", "destination_url",
  "category", "product_type", "category_path", "fit_attributes",
  "rating", "review_count", "offers_count", "shade_count",
  "variants_count", "listed_seller_count", "other_seller_listings_truncated",
]);

export const TEXT_MAX = 200;
export const ACTIVES_MAX = 6;
export const OPTION_NAMES_MAX = 12;
export const INGREDIENTS_MAX = 4000;

const PRICE_SOURCES = new Set(["live", "cache", "stored", "merchant_live"]);
const STORE_LINKS = Object.freeze(["destination_url", "merchant_canonical_url", "external_url", "canonical_url", "url"]);

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export function shortText(text, max = TEXT_MAX) {
  if (typeof text !== "string") return undefined;
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line || undefined;
  const cut = line.slice(0, max);
  const word = cut.lastIndexOf(" ");
  return `${(word > max - 40 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

function namesOf(list) {
  if (!Array.isArray(list)) return [];
  return list.map((x) => shortText(typeof x === "string" ? x : x?.name, 60)).filter(Boolean).slice(0, ACTIVES_MAX);
}

function namedOptions(variants) {
  if (!Array.isArray(variants) || !variants.some((v) => Array.isArray(v?.selected_options))) return null;
  return variants.filter(isObj).map((v) => {
    const { title, selected_options, price, currency, in_stock, last_known_price } = v;
    const option = {
      variant_id: v.variant_id ?? v.id,
      title,
      selected_options,
      price,
      currency,
      in_stock,
      last_known_price,
    };
    return Object.fromEntries(Object.entries(option).filter(([, x]) => x !== undefined && x !== null && x !== ""));
  });
}

function optionNamesOf({ variants, title }) {
  if (!Array.isArray(variants)) return [];
  const names = variants.filter(isObj).map((v) => shortText(v.title ?? v.name ?? v.option1, 60));
  return [...new Set(names)]
    .filter((name) => name && name !== title && !/^default(?: title)?$/i.test(name))
    .slice(0, OPTION_NAMES_MAX);
}

function ingredientsOf(row) {
  const list = Array.isArray(row.ingredients_inci)
    ? row.ingredients_inci.filter((x) => typeof x === "string").join(", ")
    : undefined;
  const lines = (x) => (typeof x === "string" ? shortText(x.trim().replace(/\s*\n\s*/g, " | "), Infinity) : undefined);
  const text = [row.pdp_ingredients_raw, row.raw_ingredient_text_clean, list].map(lines).find(Boolean);
  return text && text.length <= INGREDIENTS_MAX ? text : undefined;
}

export function withOptionNames({ variants, ...row }) {
  const names = optionNamesOf({ variants, title: row.title });
  return names.length ? { ...row, option_names: names } : row;
}

function otherSellersOf(row) {
  if (!Array.isArray(row.other_seller_listings)) return [];
  return row.other_seller_listings
    .filter(isObj)
    .map(({ merchant_id, pivota_signature_id, product_key }) => ({
      merchant_id,
      product_id: pivota_signature_id || product_key,
    }));
}

export function storeLinkOf(product, market) {
  return isObj(product) ? storeLinks.firstStoreProductLink(STORE_LINKS.map((field) => product[field]), market) : null;
}

export function partnerProductRow(row, market) {
  if (!isObj(row)) return row;
  const out = {};
  for (const field of PARTNER_PRODUCT_FIELDS) {
    if (row[field] !== undefined && row[field] !== null && row[field] !== "") out[field] = row[field];
  }
  if (out.product_id === undefined && row.id !== undefined && row.id !== null) out.product_id = row.id;
  if (!out.brand && typeof row.vendor === "string" && row.vendor) out.brand = row.vendor;
  const picture = out.image_url
    ? null
    : [row.images, row.image_urls].flat().find((x) => typeof x === "string" && x.startsWith("https://"));
  if (picture) out.image_url = picture;
  if (row.pivota_signature_id && row.pivota_signature_id !== out.product_id) {
    out.pivota_signature_id = row.pivota_signature_id;
  }
  if (PRICE_SOURCES.has(row.price_source)) out.price_source = row.price_source;
  if (isObj(row.commerce_verification)) {
    const { required, status, price_trusted, availability_trusted } = row.commerce_verification;
    out.commerce_verification = { required, status, price_trusted, availability_trusted };
  }
  const options = namedOptions(row.variants);
  const names = options ? [] : optionNamesOf(row);
  if (options) out.variants = options;
  else if (names.length) out.option_names = names;
  const others = otherSellersOf(row);
  if (others.length) out.other_seller_listings = others;
  const description = shortText(row.description);
  if (description) out.description = description;
  const reason =
    shortText(row.recommendation_reason) ??
    shortText(row.match_reason) ??
    shortText(row.trip_context_reason);
  if (reason) out.recommendation_reason = reason;
  const actives = namesOf(row.active_ingredients);
  if (actives.length) out.active_ingredients = actives;
  const ingredients = ingredientsOf(row);
  if (ingredients) out.ingredients = ingredients;
  return Object.assign(out, storeLinkOf(row, market));
}

function optionsShown(item, max) {
  const named =
    item.matched_shopify_variant_id || item.observed_shopify_variant_id
      ? item.catalog_variants.slice(0, 1)
      : [];
  const rest = item.catalog_variants.slice(named.length);
  const inStock = (option) => option?.catalog_available === true;
  return [...named, ...rest.filter(inStock), ...rest.filter((option) => !inStock(option))].slice(0, max);
}

export function partnerCatalogItem(item, max) {
  if (!isObj(item) || !Array.isArray(item.catalog_variants)) return item;
  const withoutCopies = ({ shcgid, shclid, ...rest }) => rest;
  const more = item.catalog_variants.length > max;
  return {
    ...withoutCopies(item),
    catalog_variants: (more ? optionsShown(item, max) : item.catalog_variants).map((option) =>
      isObj(option) ? withoutCopies(option) : option,
    ),
    ...(more ? { more_options: true } : {}),
  };
}
