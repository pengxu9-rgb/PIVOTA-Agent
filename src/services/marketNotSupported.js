'use strict';

/*
 * MARKET_NOT_SUPPORTED: a purchase that names a country, market or currency of the right form that the purchase
 * lane does not serve. Not a malformed call: a missing or badly formed field is still INVALID_ARGUMENTS.
 *
 * ONE READER for the refusal's data, wherever it comes from: the gateway's own argument checks
 * (mcp-server/src/purchaseLink.js `linkProblems`) and the backend's 400 `market_not_supported`
 * (pivota-backend routes/agent_commerce_purchases.py, read by src/services/agentPurchaseCreateClient.js). Both reach
 * the agent through this reader (mcp-server/src/toolValidationError.js), so the data has one shape on the wire:
 *
 *   { code: "MARKET_NOT_SUPPORTED", field, value, supported_markets, [supported_currencies], problems: [{field, value}] }
 *
 * `field`/`value` are the first unsupported field, `problems` lists every one (at least that one), in check order.
 * `supported_currencies` is present when a currency field is among them. `markets` is kept only where the backend
 * named its markets under that older name (the A2A door's `shipping_country_unsupported`, relayed under this code
 * since the review of 2026-12-16): the same list as `supported_markets`. Every value is checked here against a
 * strict code pattern, so nothing a caller typed but a two-letter country or three-letter currency code reaches the
 * wire. Anything else: null (the caller then answers without this data).
 */

const MARKET_NOT_SUPPORTED = 'MARKET_NOT_SUPPORTED';
const BACKEND_REASON = 'market_not_supported';

// The fields a market refusal may name, and the code form each one takes.
const COUNTRY_CODE = /^[A-Z]{2}$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const FIELD_FORM = Object.freeze({
  market_country: COUNTRY_CODE,
  'shipping_address.country': COUNTRY_CODE,
  expected_currency: CURRENCY_CODE,
});
const CURRENCY_FIELDS = Object.freeze(['expected_currency']);
const MAX_CODES = 16;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function codeList(value, form) {
  if (!Array.isArray(value) || value.length > MAX_CODES) return null;
  if (!value.every((code) => typeof code === 'string' && form.test(code)) || new Set(value).size !== value.length) return null;
  return [...value];
}

function fieldValue(entry) {
  if (!isPlainObject(entry) || typeof entry.field !== 'string' || !Object.hasOwn(FIELD_FORM, entry.field)) return null;
  if (typeof entry.value !== 'string' || !FIELD_FORM[entry.field].test(entry.value)) return null;
  return { field: entry.field, value: entry.value };
}

/**
 * The refusal's data in its one wire shape, or null when `raw` is not exactly a readable market refusal.
 * `raw`: `{ field, value, supported_markets, supported_currencies?, problems?, markets? }` (`problems` absent: the
 * one field; `markets`, when present, must be exactly `supported_markets`).
 */
function readMarketRefusal(raw) {
  if (!isPlainObject(raw)) return null;
  const first = fieldValue(raw);
  if (!first) return null;
  const problems = raw.problems === undefined ? [first] : Array.isArray(raw.problems) && raw.problems.length <= MAX_CODES
    ? raw.problems.map(fieldValue) : null;
  if (!problems || problems.length === 0 || problems.some((p) => p === null)) return null;
  if (problems[0].field !== first.field || problems[0].value !== first.value) return null;
  if (new Set(problems.map((p) => p.field)).size !== problems.length) return null;
  const markets = codeList(raw.supported_markets, COUNTRY_CODE);
  if (!markets) return null;
  const out = { code: MARKET_NOT_SUPPORTED, field: first.field, value: first.value, supported_markets: markets };
  if (problems.some((p) => CURRENCY_FIELDS.includes(p.field))) {
    const currencies = codeList(raw.supported_currencies, CURRENCY_CODE);
    if (!currencies) return null;
    out.supported_currencies = currencies;
  }
  out.problems = problems;
  if (raw.markets !== undefined) {
    const legacy = codeList(raw.markets, COUNTRY_CODE);
    if (!legacy || legacy.length !== markets.length || legacy.some((code, i) => code !== markets[i])) return null;
    out.markets = legacy;
  }
  return out;
}

// The backend names the field as ITS request names it; the agent is told the tool argument that carried it.
const BACKEND_FIELDS = Object.freeze({
  market_country: 'market_country',
  'buyer.shipping_address.country': 'shipping_address.country',
  expected_currency: 'expected_currency',
});

// EXACTLY the keys the backend's one builder sends (pivota-backend services/payment_orchestration/a2a_markets.py
// `market_not_supported_refusal`), with the app's `error`: `supported_currencies` only for the currency field. A key
// missing or one more (`problems`, `markets`, anything): not this refusal's data, so null, and the caller answers
// without it, as for any unreadable data.
const BACKEND_KEYS = Object.freeze(['error', 'field', 'value', 'supported_markets']);
const BACKEND_CURRENCY_KEYS = Object.freeze([...BACKEND_KEYS, 'supported_currencies']);

/** The backend refusal's data, its field in the tool's name: the app envelope's `detail` when it is an object, else
 * the top-level body. One field (the backend names one market source per request). */
function readBackendMarketRefusal(body) {
  if (!isPlainObject(body)) return null;
  const source = isPlainObject(body.detail) ? body.detail : body;
  if (source.error !== BACKEND_REASON) return null;
  if (typeof source.field !== 'string' || !Object.hasOwn(BACKEND_FIELDS, source.field)) return null;
  const keys = BACKEND_FIELDS[source.field] === 'expected_currency' ? BACKEND_CURRENCY_KEYS : BACKEND_KEYS;
  const sent = Object.keys(source);
  if (sent.length !== keys.length || !keys.every((key) => Object.hasOwn(source, key))) return null;
  return readMarketRefusal({ ...source, field: BACKEND_FIELDS[source.field] });
}

module.exports = {
  MARKET_NOT_SUPPORTED,
  BACKEND_REASON,
  readMarketRefusal,
  readBackendMarketRefusal,
};
