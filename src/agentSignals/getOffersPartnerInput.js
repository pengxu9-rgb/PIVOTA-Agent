'use strict';

// get_offers: A PARTNER NAMES THE PRODUCT BY GTIN, PRODUCT URL OR BRAND + NAME + VARIANT (P5).
//
// GET_OFFERS_PARTNER_INPUT = off (default) | on, read per call. Off, nothing here runs: the arguments are not
// declared, not picked by the tool surface and not forwarded by makeGetOffers, and every answer is byte-identical.
// On, and only when the call names no `product_id` / `product_group_id` (an id always wins):
//   - `gtin`, `product_url` and `product` ({brand, title, variant_title}) are checked by the SAME rules as the
//     backend's (pivota-backend services/offers_partner_input.py), so a bad value is refused by name
//     (`gtin_invalid`, `product_url_invalid`, `product_invalid`) before any backend call;
//   - they are forwarded to offers.resolve, which resolves a gtin or product_url ONLY to an EXACT match in
//     Pivota's own stored data (one stored product -> its offers; several -> `ambiguous`, none -> `unresolved`,
//     no offers either way). A URL is never fetched, here or there. A `product` description is never resolved
//     by text: it is always `unresolved`, kept for a later live search;
//   - the answer's metadata carries the backend's `subject_resolution` ({by, status}, fixed vocabularies; status
//     `unavailable` -- the lookup failed or timed out -- is retriable). A call that names an id AND carries a
//     partner field is answered for the id, and says so ({by: product_id | product_group_id, status: resolved});
//     a call that carries no partner field gains nothing. The backend's `partner_anchor` (the caller's own
//     inputs, echoed back) is kept on the result under the non-enumerable PARTNER_ANCHOR symbol for the live
//     lane (a later PR): no agent sees it.

const GET_OFFERS_PARTNER_INPUT_ENV = 'GET_OFFERS_PARTNER_INPUT';

const GTIN_LENGTHS = new Set([8, 12, 13, 14]);
const PRODUCT_URL_MAX_CHARS = 2048;
const PRODUCT_FIELD_MAX_CHARS = 300;
const PRODUCT_FIELDS = Object.freeze(['brand', 'title', 'variant_title']);
const SUBJECT_BY = Object.freeze(['product_id', 'product_group_id', 'gtin', 'product_url', 'product', 'none']);
const SUBJECT_STATUS = Object.freeze(['resolved', 'ambiguous', 'unresolved', 'unavailable']);
const REFUSAL_REASONS = Object.freeze(['gtin_invalid', 'product_url_invalid', 'product_invalid']);
// The internal field of a getOffers result that holds the backend's partner_anchor (never serialized).
const PARTNER_ANCHOR = Symbol('getOffersPartnerAnchor');

const DEFAULT_PORTS = { http: 80, https: 443 };
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
// What Python's urlsplit reads: scheme ":" "//" netloc path ["?" query] ["#" fragment].
const URL_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/s;
// Whitespace or a control/format/unassigned character anywhere (Python: str.isspace() or category C*).
const SPACE_OR_CONTROL_RE = /[\s\p{C}]/u;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** GET_OFFERS_PARTNER_INPUT=on, read per call. Anything else (absent, off, a typo, `1`) is off. */
function getOffersPartnerInputEnabled(env = process.env) {
  return String((env && env[GET_OFFERS_PARTNER_INPUT_ENV]) || '').trim().toLowerCase() === 'on';
}

/** Absent, null or a blank string names nothing (the market rule, marketIsUnnamed). */
function unnamed(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** At most `max` code points. A code point is one or two UTF-16 units, so a string longer than 4 * max units is
 * certainly over (and refused without being spread into code points), and one of at most max units is under. */
function codePointsAtMost(text, max) {
  if (text.length > 4 * max) return false;
  if (text.length <= max) return true;
  return [...text].length <= max;
}

/** The URL a call sent: `product_url`, else `productUrl`; `{ conflict: true }` when both are sent and differ. */
function productUrlOf(p) {
  const a = p.product_url;
  const b = p.productUrl;
  if (a !== undefined && b !== undefined && a !== b) return { conflict: true };
  return { value: a !== undefined ? a : b };
}

/** The call carries a partner field that names something (blank and null name nothing). */
function carriesPartnerInput(p = {}) {
  const url = productUrlOf(p);
  if (url.conflict || !unnamed(p.gtin) || !unnamed(url.value)) return true;
  if (p.product === undefined || p.product === null) return false;
  if (!isPlainObject(p.product)) return true;
  return PRODUCT_FIELDS.some((key) => !unnamed(p.product[key]));
}

/** GS1 mod-10: weights 3,1,3,... from the digit left of the check digit, leftwards. */
function gs1CheckDigitOk(digits) {
  const body = digits.slice(0, -1);
  let weighted = 0;
  for (let i = 0; i < body.length; i += 1) {
    weighted += Number(body[body.length - 1 - i]) * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (weighted % 10)) % 10 === Number(digits[digits.length - 1]);
}

/**
 * The GTIN-14 a `gtin` names, or null. ASCII digits only, 8/12/13/14 long, not all zeros, check digit valid;
 * surrounding whitespace trimmed, nothing inside. GS1 right-aligns the shorter forms in the 14-digit one.
 */
function gtin14OrNull(raw) {
  if (typeof raw !== 'string') return null;
  const digits = raw.trim();
  if (!/^[0-9]+$/.test(digits) || !GTIN_LENGTHS.has(digits.length)) return null;
  if (!/[1-9]/.test(digits) || !gs1CheckDigitOk(digits)) return null;
  return digits.padStart(14, '0');
}

/**
 * True when `raw` is a product URL the backend reads: http(s), at most 2048 characters (code points), no
 * whitespace or control character anywhere, no credentials, a numeric port in range, and a dotted DNS host that
 * is not an IP literal. The backend normalises it; this door only refuses what the backend would refuse.
 */
function productUrlAcceptable(raw) {
  if (typeof raw !== 'string') return false;
  const text = raw.trim();
  if (!text || !codePointsAtMost(text, PRODUCT_URL_MAX_CHARS) || SPACE_OR_CONTROL_RE.test(text)) return false;
  const m = URL_RE.exec(text);
  if (!m) return false;
  const scheme = m[1].toLowerCase();
  const netloc = m[2];
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_PORTS, scheme) || netloc.includes('@')) return false;
  if (netloc.includes('[') || netloc.includes(']')) return false;
  const colon = netloc.indexOf(':');
  const host = (colon === -1 ? netloc : netloc.slice(0, colon)).toLowerCase();
  const port = colon === -1 ? '' : netloc.slice(colon + 1);
  if (port !== '' && (!/^[0-9]+$/.test(port) || Number(port) > 65535)) return false;
  if (!HOST_RE.test(host)) return false;
  // A dotted name whose last label is all digits is an IPv4 literal, not a store's host.
  if (/^[0-9]+$/.test(host.slice(host.lastIndexOf('.') + 1))) return false;
  return true;
}

/**
 * The partner inputs of a get_offers call: `{ forward }` (the members to send offers.resolve, possibly empty) or
 * `{ refused }` naming the first malformed one (gtin, then product_url, then product). Absent, null and blank
 * values name nothing. The values forwarded are the caller's own, trimmed; the backend validates them again.
 */
function readPartnerInput(p = {}) {
  const forward = {};
  if (!unnamed(p.gtin)) {
    if (!gtin14OrNull(p.gtin)) return { refused: 'gtin_invalid' };
    forward.gtin = p.gtin.trim();
  }
  const url = productUrlOf(p);
  if (url.conflict) return { refused: 'product_url_invalid' };
  if (!unnamed(url.value)) {
    if (!productUrlAcceptable(url.value)) return { refused: 'product_url_invalid' };
    forward.product_url = url.value.trim();
  }
  if (p.product !== undefined && p.product !== null) {
    if (!isPlainObject(p.product)) return { refused: 'product_invalid' };
    const described = {};
    for (const key of PRODUCT_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(p.product, key)) continue;
      const value = p.product[key];
      if (unnamed(value)) continue;
      if (typeof value !== 'string' || !codePointsAtMost(value.trim(), PRODUCT_FIELD_MAX_CHARS)) return { refused: 'product_invalid' };
      described[key] = value.trim();
    }
    if (Object.keys(described).length) forward.partner_product = described;
  }
  return { forward };
}

/** The backend's subject_resolution, only in the fixed vocabularies; anything else is null. */
function subjectResolutionOf(res) {
  const sr = isPlainObject(res) ? res.subject_resolution : null;
  if (!isPlainObject(sr) || !SUBJECT_BY.includes(sr.by) || !SUBJECT_STATUS.includes(sr.status)) return null;
  // `unavailable` is always retriable: the lookup could not be finished, so asking again may answer.
  return sr.status === 'unavailable' ? { by: sr.by, status: sr.status, retriable: true } : { by: sr.by, status: sr.status };
}

function cappedString(v, max) {
  return typeof v === 'string' && v.trim() && codePointsAtMost(v, max) ? v : null;
}

/** The backend's partner_anchor, rebuilt from its known members only (each a capped string), or null. */
function partnerAnchorOf(res) {
  const a = isPlainObject(res) ? res.partner_anchor : null;
  if (!isPlainObject(a)) return null;
  const out = {};
  const gtin = cappedString(a.gtin, 14);
  if (gtin) out.gtin = gtin;
  const url = cappedString(a.product_url, PRODUCT_URL_MAX_CHARS);
  if (url) out.product_url = url;
  if (isPlainObject(a.product)) {
    const product = {};
    for (const key of PRODUCT_FIELDS) {
      const v = cappedString(a.product[key], PRODUCT_FIELD_MAX_CHARS);
      if (v) product[key] = v;
    }
    if (Object.keys(product).length) out.product = product;
  }
  return out;
}

/**
 * A partner line's product text for the live lane's five-stage shadow, and nothing else of the line: brand, title and
 * variant_title, each a capped string (owner 2026-12-02: "Partner's three fields" for the judge, "Yes, allow the search"
 * for the catalog search's words). Never its gtin or its link. Null when it names none of the three.
 */
function partnerTextOf(res) {
  const a = partnerAnchorOf(res);
  const product = a && isPlainObject(a.product) ? a.product : null;
  if (!product) return null;
  const out = {};
  for (const key of PRODUCT_FIELDS) if (product[key]) out[key] = product[key];
  return Object.keys(out).length ? Object.freeze(out) : null;
}

/**
 * The product the backend answered a RESOLVED partner input for: `{ productId, variantId }` (its
 * `input.product_id`, and `input.sku_id` when a GTIN named one variant), or null.
 */
function resolvedSubjectOf(res) {
  const sr = subjectResolutionOf(res);
  if (!sr || sr.status !== 'resolved' || (sr.by !== 'gtin' && sr.by !== 'product_url')) return null;
  const input = isPlainObject(res.input) ? res.input : {};
  const id = typeof input.product_id === 'string' && input.product_id.trim() ? input.product_id.trim() : null;
  if (!id) return null;
  const sku = typeof input.sku_id === 'string' && input.sku_id.trim() ? input.sku_id.trim() : null;
  return { productId: id, variantId: sku };
}

/** `result` with the anchor on its internal, non-enumerable field (JSON and spreads never carry it). */
function withPartnerAnchor(result, anchor) {
  if (isPlainObject(result) && anchor) {
    Object.defineProperty(result, PARTNER_ANCHOR, { value: anchor, enumerable: false, configurable: true, writable: false });
  }
  return result;
}

const INPUT_SCHEMA_PROPERTIES = Object.freeze({
  gtin: {
    type: 'string',
    description:
      "The product's GS1 barcode (GTIN-8, UPC-A/GTIN-12, EAN-13 or GTIN-14): digits only, with a valid check digit. Used only when no product_id is given, and matched EXACTLY against the barcodes Pivota has stored: one stored product -> its offers (for the one variant the barcode names, when it names one); several -> metadata.subject_resolution.status `ambiguous` and no offers; none -> `unresolved` and no offers; `unavailable` means the lookup failed: ask again. A malformed value is refused (`gtin_invalid`).",
  },
  product_url: {
    type: 'string',
    description:
      "The product page's http(s) URL (at most 2048 characters). Used only when no product_id or gtin is given, and matched EXACTLY against the product page URLs Pivota has stored, after normalising both (lower-case scheme and host, no `www.`, no fragment, no trailing slash, no tracking parameters such as utm_*; every other query parameter counts). It is never fetched. A store's home page names no product (`unresolved`). One stored product -> its offers; several -> `ambiguous`; none -> `unresolved` (no offers). A malformed value is refused (`product_url_invalid`).",
  },
  product: {
    type: 'object',
    additionalProperties: false,
    description:
      "The product as you know it: brand, name and variant (each at most 300 characters). It is NOT matched by text: a call that names the product only this way is answered with no offers and metadata.subject_resolution.status `unresolved`. A malformed value is refused (`product_invalid`).",
    properties: {
      brand: { type: 'string' },
      title: { type: 'string', description: 'The product name.' },
      variant_title: { type: 'string', description: 'The shade, size or other variant.' },
    },
  },
});

const DESCRIPTION_SENTENCE =
  " If you do not have Pivota's product_id, you may name the product by `gtin` (its barcode) or `product_url` (its page): only an EXACT match with what Pivota has stored is answered, and `metadata.subject_resolution` ({by, status}) says how the product was named and whether it was resolved (`resolved`), matched several products (`ambiguous`) or none (`unresolved`); the last two return no offers. `product` (brand, title, variant_title) is accepted but never matched by text.";

module.exports = {
  GET_OFFERS_PARTNER_INPUT_ENV,
  PARTNER_ANCHOR,
  REFUSAL_REASONS,
  SUBJECT_BY,
  SUBJECT_STATUS,
  INPUT_SCHEMA_PROPERTIES,
  DESCRIPTION_SENTENCE,
  getOffersPartnerInputEnabled,
  gs1CheckDigitOk,
  gtin14OrNull,
  productUrlAcceptable,
  readPartnerInput,
  carriesPartnerInput,
  subjectResolutionOf,
  partnerAnchorOf,
  partnerTextOf,
  resolvedSubjectOf,
  withPartnerAnchor,
};
