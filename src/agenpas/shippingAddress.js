'use strict';

/*
 * AgenPas shipping-address collection (docs/agenpas.md, "Shipping address"). The ONE place that knows the backend's
 * names for this step, so a renamed field changes here only:
 *
 *   the request   the unified view's `next_action: {kind: "shipping_address", fields_missing: [...], expires_at,
 *                 prefill?: {...}}` in a state before placing, or the state `needs_shipping_address`
 *   the answer    POST body {email, firstName, lastName, phone, addressLine1, addressLine2, city, region, postalCode,
 *                 country}: the backend door's own field names, which the page uses as-is
 *
 * VALIDATION here is the gateway's (the backend validates again). Every message is a CODE, never the value: nothing
 * a buyer typed is ever echoed back or logged.
 *
 * THE COUNTRY is the one the backend names for this purchase (`next_action.country`: the purchase's own market);
 * unknown or absent reads as the US, as before. A submitted country must be exactly it. A phone number without a
 * `+` is read in that country: its calling code added, a leading trunk 0 dropped where the country dials one.
 *
 * NO ADDRESS FORMAT RULES OF OURS: a state and a ZIP are the buyer's as written (printable, within the length
 * cap). Which fields a store needs, and in what format, is the store platform's to say in its checkout, and Visa
 * validates what it is sent.
 */

/** The backend door's fields, in the order the form shows them. */
const ADDRESS_FIELDS = Object.freeze([
  'email', 'firstName', 'lastName', 'phone', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'country',
]);
const OPTIONAL_FIELDS = new Set(['addressLine2']);
// Left out of the "names no fields, so asks for all" fallback: the payment partner asks for neither a state nor a ZIP,
// and the store's own checkout asks if it needs one. A request that LISTS them still requires them (the backend's
// word); the page offers them as optional only when it adds them itself.
const NOT_ASKED_BY_DEFAULT = new Set(['region', 'postalCode']);

// Spellings the backend might use in `fields_missing` / `prefill` -> the door's name. Only this table changes when it does.
const FIELD_ALIASES = Object.freeze({
  email: 'email', buyer_email: 'email',
  firstName: 'firstName', first_name: 'firstName', given_name: 'firstName',
  lastName: 'lastName', last_name: 'lastName', family_name: 'lastName',
  phone: 'phone',
  addressLine1: 'addressLine1', address_line1: 'addressLine1', address_line_1: 'addressLine1',
  addressLine2: 'addressLine2', address_line2: 'addressLine2', address_line_2: 'addressLine2',
  city: 'city',
  region: 'region', state: 'region',
  postalCode: 'postalCode', postal_code: 'postalCode', zip: 'postalCode',
  country: 'country',
});

const ACTION_KIND = 'shipping_address';
const STATE = 'needs_shipping_address';
const PRE_PLACING = new Set(['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', STATE]);

// The rail's markets: calling code, and whether a national number starts with a trunk 0 that the + form drops.
const MARKET_PHONES = Object.freeze({
  US: { calling: '1', trunk: false }, CA: { calling: '1', trunk: false }, AU: { calling: '61', trunk: true },
  NZ: { calling: '64', trunk: true }, SG: { calling: '65', trunk: false }, JP: { calling: '81', trunk: true },
  KR: { calling: '82', trunk: true }, TW: { calling: '886', trunk: true }, HK: { calling: '852', trunk: false },
});
const COUNTRIES = Object.freeze(Object.keys(MARKET_PHONES));
// Each market's international dialling prefixes ("00" everywhere), longest first. A number that starts with one must
// carry the market's own calling code right after it (an address in Korea has a Korean phone), else it is refused.
const INTL_PREFIXES = Object.freeze(Object.fromEntries(Object.entries({
  US: ['011'], CA: ['011'], AU: ['0011'], NZ: [], SG: ['000', '001', '002', '008', '018', '019'],
  JP: ['010', '001', '0033', '0041', '0061'], KR: ['001', '002', '005', '006', '008', '00700'],
  TW: ['002', '005', '006', '007', '009', '019'], HK: ['001', '0080', '009'],
}).map(([code, list]) => [code, Object.freeze([...new Set([...list, '00'])].sort((a, b) => b.length - a.length))])));
const DEFAULT_COUNTRY = 'US';

const MAX_FIELD_CHARS = 200;
// The backend's own caps for these two (a2a_shipping_address.MAX_LENGTH), so the gateway refuses what the backend would.
const FIELD_MAX_CHARS = Object.freeze({ region: 100, postalCode: 32 });
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;
const PHONE_CHARS_RE = /^[0-9+\s\-().]+$/;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function canonicalField(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(FIELD_ALIASES, name) ? FIELD_ALIASES[name] : null;
}

function iso(value, nowMs) {
  if (value === undefined || value === null) return { iso: null, past: false };
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(t)) return { iso: null, past: true }; // present but unreadable: not offered
  return { iso: new Date(t).toISOString(), past: t <= nowMs };
}

/**
 * The address request the view carries, or null. `state` is the projected state; `rawAction` the view's action object.
 * @returns {{ fields_missing: string[], expires_at: string|null, prefill: object } | null}
 */
function readAddressRequest(state, rawAction, { now, currency } = {}) {
  const nowMs = typeof now === 'number' ? now : Date.now();
  const asks = isPlainObject(rawAction) && rawAction.kind === ACTION_KIND;
  if (!PRE_PLACING.has(state) || (!asks && state !== STATE)) return null;
  const listed = asks && Array.isArray(rawAction.fields_missing) ? rawAction.fields_missing : [];
  const fields = [...new Set(listed.map(canonicalField).filter(Boolean))];
  // A state that asks without naming fields asks for all of them but the state and the ZIP (NOT_ASKED_BY_DEFAULT).
  const missing = fields.length ? ADDRESS_FIELDS.filter((f) => fields.includes(f))
    : (asks && listed.length ? [] : ADDRESS_FIELDS.filter((f) => !NOT_ASKED_BY_DEFAULT.has(f)));
  if (!missing.length) return null;
  const expires = asks ? iso(rawAction.expires_at, nowMs) : { iso: null, past: false };
  if (expires.past) return null;
  const prefill = {};
  if (asks && isPlainObject(rawAction.prefill)) {
    for (const [key, value] of Object.entries(rawAction.prefill)) {
      const field = canonicalField(key);
      if (field && typeof value === 'string' && value.length <= MAX_FIELD_CHARS && !CONTROL_RE.test(value)) prefill[field] = value;
    }
  }
  const named = asks && typeof rawAction.country === 'string' ? rawAction.country.toUpperCase() : '';
  if (!COUNTRIES.includes(named) && currency !== undefined && currency !== 'USD') {
    // No country named for a purchase not known to be in dollars (a `needs_shipping_address` state with no action,
    // a backend that sends none, or a currency the view could not read: null): the US form would be refused as
    // `unsupported_country`. No form; the buyer is never shown a country the purchase cannot ship to.
    return null;
  }
  return { fields_missing: missing, expires_at: expires.iso, prefill, country: COUNTRIES.includes(named) ? named : DEFAULT_COUNTRY };
}

function normalisePhone(raw, country = DEFAULT_COUNTRY) {
  if (!PHONE_CHARS_RE.test(raw)) return null;
  let digits = raw.replace(/[\s\-().]/g, '');
  const plus = digits.startsWith('+');
  digits = digits.replace(/^\+/, '');
  // At most 15 digits after a calling code (E.164), plus an international prefix of up to 5.
  if (!/^[0-9]{7,20}$/.test(digits) || digits.includes('+')) return null;
  const code = MARKET_PHONES[country] ? country : DEFAULT_COUNTRY;
  const market = MARKET_PHONES[code];
  let e164 = null;
  if (plus) {
    if (digits.startsWith('0')) return null; // no calling code starts with 0
    e164 = digits;
  } else {
    // An international dialling prefix ("0082 10…", "001 82 10…" in Korea, "0011 61…" in Australia): the market's own
    // calling code must follow it. Another one, or none, is refused (never read as a national number).
    const prefixes = INTL_PREFIXES[code].filter((p) => digits.startsWith(p));
    if (prefixes.length) {
      // "0082…" in Korea starts with both "008" and "00": the prefix the calling code follows is the one dialled.
      const prefix = prefixes.find((p) => digits.startsWith(p + market.calling));
      if (!prefix) return null;
      e164 = digits.slice(prefix.length);
    }
  }
  if (e164 !== null) {
    // "+82 010…": the trunk 0 a buyer keeps after their own country's code is dropped.
    if (market.trunk && e164.startsWith(`${market.calling}0`)) e164 = market.calling + e164.slice(market.calling.length + 1);
    return /^[0-9]{8,15}$/.test(e164) ? `+${e164}` : null;
  }
  if (market.calling === '1') {
    if (digits.length === 10) return `+1${digits}`; // a US / Canadian number without its country code
    if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
    return null;
  }
  if (digits.startsWith(market.calling) && digits.length > market.calling.length + 6) {
    return digits.length <= 15 ? `+${digits}` : null; // the code typed without +
  }
  const national = market.trunk ? digits.replace(/^0/, '') : digits;
  const full = `${market.calling}${national}`;
  return /^[0-9]{8,15}$/.test(full) ? `+${full}` : null;
}

/**
 * Validate a submitted address. `required` lists the fields that must be present (the view's fields_missing);
 * any other known field may be present; an unknown field is refused. Never returns or logs a submitted value in an
 * error: only `{field: code}`.
 * @returns {{ ok: true, value: object } | { ok: false, field_errors: object }}
 */
function validateAddress(body, { required = [], country = DEFAULT_COUNTRY } = {}) {
  const market = COUNTRIES.includes(country) ? country : DEFAULT_COUNTRY;
  const errors = {};
  if (!isPlainObject(body)) return { ok: false, field_errors: { _body: 'invalid' } };
  for (const key of Object.keys(body)) {
    if (!ADDRESS_FIELDS.includes(key)) errors[key.length <= 40 && /^[A-Za-z0-9_]+$/.test(key) ? key : '_body'] = 'unknown_field';
  }
  const value = {};
  for (const field of ADDRESS_FIELDS) {
    const raw = body[field];
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
      if (required.includes(field) && !OPTIONAL_FIELDS.has(field)) errors[field] = 'required';
      continue;
    }
    if (typeof raw !== 'string') { errors[field] = 'invalid'; continue; }
    const v = raw.trim();
    if (v.length > (FIELD_MAX_CHARS[field] || MAX_FIELD_CHARS)) { errors[field] = 'too_long'; continue; }
    if (CONTROL_RE.test(v)) { errors[field] = 'invalid_characters'; continue; }
    switch (field) {
      case 'email':
        if (!EMAIL_RE.test(v)) errors[field] = 'invalid_email'; else value[field] = v;
        break;
      case 'phone': {
        const p = normalisePhone(v, market);
        if (!p) errors[field] = 'invalid_phone'; else value[field] = p;
        break;
      }
      case 'country': {
        const c = v.toUpperCase();
        if (c !== market) errors[field] = 'unsupported_country'; else value[field] = c;
        break;
      }
      default:
        value[field] = v.replace(/\s+/g, ' ');
    }
  }
  if (!Object.keys(value).length && !Object.keys(errors).length) errors._body = 'empty';
  return Object.keys(errors).length ? { ok: false, field_errors: errors } : { ok: true, value };
}

/** The backend's 422 field errors, kept only as {known field: code}. */
function sanitizeFieldErrors(raw) {
  const out = {};
  const src = isPlainObject(raw) ? raw : {};
  for (const [key, code] of Object.entries(src)) {
    const field = canonicalField(key);
    if (field && typeof code === 'string' && /^[a-z0-9_]{1,48}$/.test(code)) out[field] = code;
  }
  return out;
}

module.exports = {
  ACTION_KIND,
  ADDRESS_FIELDS,
  COUNTRIES,
  STATE,
  readAddressRequest,
  sanitizeFieldErrors,
  validateAddress,
};
