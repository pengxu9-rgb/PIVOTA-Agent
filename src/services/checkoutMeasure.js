'use strict';

/**
 * Checkout measure (the live total check's P0, probe P): open a store's checkout link in a headless
 * browser, enter a TEST shipping location, pick the cheapest rate, and read the order summary the
 * store shows: lines, shipping, tax, fees, discount, total. A MEASUREMENT. It never pays, never
 * places an order, never types into a payment field.
 *
 * NEVER SUBMITTED, three layers (docs/checkout-measure-boundary.md):
 *  1. The job clicks nothing but radio inputs (`checkRadio`): a radio selects, it cannot submit.
 *     Every other click, any key press, and any reload or back are absent from this module.
 *  2. Requests. In BOTH modes, a non-GET request that is or may be a submit (`submitReason`: order,
 *     checkout, pay, confirm words in its path, actions and GraphQL operations; anonymous, unreadable or
 *     oversized GraphQL) is refused. In MEASURE mode every other non-GET request, to ANY host, is
 *     refused too unless its key (method, host, masked path, action names, GraphQL operations, batched
 *     Store API paths) is on the store's allowlist from a dry run. A DRY RUN has no allowlist: it lets
 *     the other non-GET requests through and records their keys, so there the submit rule and layer 1
 *     are the only guards.
 *  3. The first refused request closes the browser context; the result records it.
 * WebSockets are closed. Service workers are blocked. Every request's URL passes the public-host
 * guard, and the browser's only egress is the public-only CONNECT proxy.
 *
 * WHAT IS RETURNED: parsed figures, keys, counts, booleans and hashes. Never the page text, a URL
 * beyond its host, a cookie, or the address.
 */

const crypto = require('node:crypto');
const { validatePublicBrowserUrl } = require('./commerceStorefrontAudit');
const { createPublicOnlyConnectProxy } = require('./publicOnlyConnectProxy');

/** The backend crawler's declared identity (pivota-backend services/crawl_identity.py, renamed from PivotaBot in be#3087). */
const DECLARED_USER_AGENT = 'Mozilla/5.0 (compatible; PivotaAgent/1.0; +https://pivota.cc)';
const MODES = Object.freeze(['dry_run', 'measure']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_KEYS = 200;
const SETTLE_INTERVAL_MS = 2000;
const SETTLE_MAX_MS = 20000;
const NAV_TIMEOUT_MS = 30000;
const FIELD_TIMEOUT_MS = 4000;
const MAX_TEXT = 40000;

/**
 * WHAT COUNTS AS A SUBMIT. Refused in BOTH modes, before any allowlist (layer 2's floor). A dry run has no
 * allowlist, so this rule is all that stands between page script and a real order there: it is broad on
 * purpose, and a false hit only costs a measurement.
 *
 * Words are read from: the final named path segment (ids masked away, `.json` dropped), every batched
 * Store API path, the `wc-ajax` value, an `action` (query, form or JSON body; WordPress admin-ajax),
 * JSON body `method`/`type`, and GraphQL operation names (URL, JSON or form body, and named mutations in
 * the document). Camel case and any non-letter split words; case is ignored.
 */
const SUBMIT_WORDS = new Set(['submit', 'complete', 'completion', 'charge', 'capture', 'authorize', 'authorise', 'pay',
  'payment', 'payments', 'purchase', 'confirm', 'checkout', 'saveorder', 'placeorder', 'createorder']);
const SUBMIT_PAIRS = [['place', 'order'], ['create', 'order'], ['save', 'order'], ['new', 'order'], ['process', 'order'],
  ['order', 'create'], ['order', 'place'], ['add', 'order']];
/** A final path segment that IS an order or checkout endpoint (Woo native POST /checkout/, /api/orders.json, Shopify classic /checkouts/<token> and its /processing). */
const SUBMIT_SEGMENTS = new Set(['checkout', 'checkouts', 'order', 'orders', 'payment-information', 'saveorder', 'placeorder', 'processing']);
const MAX_PATH = 200;
const MAX_POST_BYTES = 1024 * 1024;

function words(value) {
  return String(value || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function submitWords(value) {
  const w = words(value);
  if (w.some((x) => SUBMIT_WORDS.has(x))) return true;
  return w.some((x, i) => SUBMIT_PAIRS.some(([a, b]) => x === a && w[i + 1] === b));
}

function isSubmitOperation(op) { return submitWords(op); }

/** A label that names paying or ordering. Used to DETECT such controls; nothing is ever clicked by label. */
const SUBMIT_LABEL = /\b(?:pay(?:\s+now)?|place\s+(?:my\s+)?order|complete\s+(?:my\s+)?(?:order|purchase)|buy(?:\s+now)?|submit\s+order|confirm\s+(?:and\s+pay|order|purchase))\b|결제하기|주문하기|購入する|注文を確定|立即支付|提交订单/i;

// ── layer 2: request keys and the gate ────────────────────────────────────────────────────────────

const OP_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ACTION_TOKEN = /^[A-Za-z0-9_-]{1,64}$/;

function isIdSegment(segment) {
  return /^\d{4,}$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment)
    || (segment.length >= 16 && /\d/.test(segment) && /^[A-Za-z0-9_.~-]+$/.test(segment));
}

function normalizePath(pathname) {
  return String(pathname || '/').split('/').map((seg) => (isIdSegment(seg) ? '*' : seg)).join('/');
}

/** The last path segment that is a name (not an id), lower case, without a .json/.xml extension. */
function finalNamedSegment(pathname) {
  const segs = String(pathname || '').split('/').filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i -= 1) {
    if (!isIdSegment(segs[i]) && segs[i] !== '*') return segs[i].toLowerCase().replace(/\.(?:json|xml)$/, '');
  }
  return '';
}

function token(value, re) {
  return typeof value === 'string' && value ? (re.test(value) ? value : 'unreadable') : null;
}

/**
 * The request's parts. `risk` names why it must be treated as a submit (unreadable or oversized GraphQL,
 * an anonymous mutation, a path too long to key), or is null.
 */
function requestParts({ method, url, postData }) {
  const M = String(method || '').toUpperCase();
  let parsed;
  try { parsed = new URL(url); } catch { return { M, host: null, rawPath: '', path: '', actions: [], ops: [], batch: [], risk: 'unparseable_url' }; }
  const host = parsed.hostname.toLowerCase();
  const rawPath = parsed.pathname;
  const actions = new Set(); const ops = new Set(); const batch = [];
  let risk = rawPath.length > MAX_PATH ? 'path_too_long' : null;
  const add = (set, v, re) => { const t = token(v, re); if (t) set.add(t); };
  add(actions, parsed.searchParams.get('wc-ajax'), ACTION_TOKEN);
  add(actions, parsed.searchParams.get('action'), ACTION_TOKEN);
  add(ops, parsed.searchParams.get('operationName'), OP_TOKEN);
  const graphqlPath = /graphql/i.test(rawPath);
  const text = typeof postData === 'string' ? postData : '';
  if (text.length > MAX_POST_BYTES) risk = risk || 'body_too_large';
  let json = null; let form = null;
  if (text && text.length <= MAX_POST_BYTES) {
    const lead = text.trimStart()[0];
    if (lead === '{' || lead === '[') { try { json = JSON.parse(text); } catch { risk = risk || 'body_unreadable'; } } else {
      try { form = new URLSearchParams(text); } catch { form = null; }
    }
  }
  const documents = [];
  for (const b of (Array.isArray(json) ? json : (json ? [json] : [])).slice(0, 50)) {
    if (!b || typeof b !== 'object') continue;
    add(ops, b.operationName, OP_TOKEN);
    add(actions, b.action, ACTION_TOKEN);
    add(actions, b.method, ACTION_TOKEN);
    add(actions, b.type, ACTION_TOKEN);
    if (typeof b.query === 'string') documents.push(b.query);
  }
  if (Array.isArray(json) && json.length > 50) risk = risk || 'batch_too_large';
  if (json && !Array.isArray(json) && Array.isArray(json.requests)) {
    for (const r of json.requests.slice(0, 50)) {
      const p = r && typeof r.path === 'string' ? r.path.split('?')[0] : 'unreadable';
      batch.push(`${String((r && r.method) || 'POST').toUpperCase()}:${normalizePath(p)}`);
    }
    if (json.requests.length > 50) risk = risk || 'batch_too_large';
  }
  if (form) {
    add(actions, form.get('action'), ACTION_TOKEN);
    add(ops, form.get('operationName'), OP_TOKEN);
    if (form.get('query')) documents.push(form.get('query'));
  }
  for (const doc of documents) {
    for (const m of doc.matchAll(/\bmutation\b\s*([A-Za-z_][A-Za-z0-9_]*)?/g)) {
      if (m[1]) ops.add(OP_TOKEN.test(m[1]) ? m[1] : 'unreadable'); else risk = risk || 'anonymous_mutation';
    }
  }
  const isGraphql = graphqlPath || documents.length > 0 || ops.size > 0;
  if (isGraphql && ops.size === 0) risk = risk || 'anonymous_graphql';
  if (graphqlPath && text && !json && !form) risk = risk || 'body_unreadable';
  if (/admin-ajax\.php$/i.test(rawPath) && actions.size === 0) risk = risk || 'anonymous_ajax_action';
  if ([...ops, ...actions].includes('unreadable')) risk = risk || 'unreadable_name';
  return { M, host, rawPath, path: normalizePath(rawPath), actions: [...actions].sort(), ops: [...ops].sort(), batch: batch.sort(), risk };
}

/** The allowlist key: method, host, masked path, action names, operation names, batched paths. No query value, no body value. */
function keyOf(parts) {
  let key = `${parts.M} ${parts.host}${parts.path}`;
  if (parts.actions.length) key += ` action=${parts.actions.join(',')}`;
  if (parts.ops.length) key += ` op=${parts.ops.join(',')}`;
  if (parts.batch.length) key += ` batch=${parts.batch.join(';')}`;
  return key;
}

function requestKey(request) {
  const parts = requestParts(request);
  return { ...parts, key: keyOf(parts) };
}

/** Why this request is a submit (or must be treated as one), or null. */
function submitReason(parts) {
  if (parts.risk) return parts.risk;
  const raw = String(parts.rawPath || '').toLowerCase();
  if (/\/wc\/store(?:\/v\d+)?\/checkout(?:\/|$)/.test(raw)) return 'store_api_checkout';
  const seg = finalNamedSegment(parts.rawPath);
  if (SUBMIT_SEGMENTS.has(seg) || submitWords(seg)) return 'path';
  for (const b of parts.batch) {
    const p = b.split(':').slice(1).join(':');
    if (/\/wc\/store(?:\/v\d+)?\/checkout(?:\/|$)/i.test(p) || SUBMIT_SEGMENTS.has(finalNamedSegment(p)) || submitWords(finalNamedSegment(p))) return 'batch_path';
  }
  if (parts.actions.some(submitWords)) return 'action';
  if (parts.ops.some(submitWords)) return 'operation';
  return null;
}

function isKnownSubmit(parts) { return submitReason(parts) !== null; }

/** Why an allowlist key cannot be loaded, or null. A key is refused if the request it names would be a submit. */
function allowlistKeyRefusal(key) {
  const m = /^(POST|PUT|PATCH|DELETE) ([a-z0-9.-]+)(\/\S*)((?: (?:action|op|batch)=\S+)*)$/.exec(String(key || ''));
  if (!m) return 'malformed';
  const fields = {};
  for (const part of m[4].trim().split(' ').filter(Boolean)) { const i = part.indexOf('='); fields[part.slice(0, i)] = part.slice(i + 1); }
  const parts = {
    M: m[1], host: m[2], rawPath: m[3], path: m[3],
    actions: fields.action ? fields.action.split(',') : [], ops: fields.op ? fields.op.split(',') : [],
    batch: fields.batch ? fields.batch.split(';') : [], risk: null,
  };
  if (/graphql/i.test(parts.rawPath) && parts.ops.length === 0) return 'anonymous_graphql';
  if (/admin-ajax\.php$/i.test(parts.rawPath) && parts.actions.length === 0) return 'anonymous_ajax_action';
  if ([...parts.ops, ...parts.actions].includes('unreadable')) return 'unreadable_name';
  return submitReason(parts);
}

/**
 * The gate. `decide` answers 'continue' or 'abort' for one request; on the first abort `onBlock`
 * runs once (layer 3). Submits (submitReason) abort in BOTH modes, before the allowlist is looked at.
 * dry_run then records the key and lets it through; measure lets through only allowlisted keys.
 */
function createRequestGate({ mode, allowlist = [], onBlock = () => {} }) {
  if (!MODES.includes(mode)) throw new Error('checkout_measure_mode_invalid');
  const keys = Array.isArray(allowlist) ? allowlist : [];
  if (mode === 'measure' && keys.length === 0) throw new Error('checkout_measure_allowlist_empty');
  if (mode === 'measure' && keys.some((k) => allowlistKeyRefusal(k) !== null)) throw new Error('checkout_measure_allowlist_key_refused');
  const allowed = new Set(keys);
  const seen = new Map();
  const state = { blocked: null, nonGet: 0, keysTruncated: false };
  function record(key) {
    if (seen.has(key)) seen.set(key, seen.get(key) + 1);
    else if (seen.size < MAX_KEYS) seen.set(key, 1);
    else state.keysTruncated = true;
  }
  function block(key, why) {
    if (!state.blocked) {
      state.blocked = { key, why };
      try { onBlock(state.blocked); } catch { /* the abort still stands */ }
    }
    return 'abort';
  }
  function decide({ method, url, postData }) {
    const m = String(method || '').toUpperCase();
    if (state.blocked) return 'abort'; // after layer 3 nothing goes out
    if (SAFE_METHODS.has(m)) return 'continue';
    state.nonGet += 1;
    const k = requestKey({ method: m, url, postData });
    record(k.key);
    const reason = submitReason(k);
    if (reason) return block(k.key, `known_submit:${reason}`);
    if (mode === 'dry_run') return 'continue';
    return allowed.has(k.key) ? 'continue' : block(k.key, 'not_allowlisted');
  }
  function summary() {
    return { mode, non_get: state.nonGet, blocked: state.blocked, keys: [...seen.entries()].map(([key, count]) => ({ key, count })), keys_truncated: state.keysTruncated };
  }
  return { decide, summary, get blocked() { return state.blocked; } };
}

// ── reading the order summary ────────────────────────────────────────────────────────────────────

const LABELS = [
  ['subtotal', /^(?:subtotal|sub-total|items?\s+subtotal|cart\s+subtotal)$/i],
  ['shipping', /^(?:shipping|delivery|shipping\s*(?:&|and)\s*handling|estimated\s+shipping)(?:\s*\(.*\))?$/i],
  ['tax', /^(?:estimated\s+taxes|taxes|tax|sales\s+tax|vat|gst|hst|pst|duties\s*(?:&|and)\s*taxes)(?:\s*\(.*\))?$/i],
  ['discount', /^(?:discount|discounts|order\s+discount|total\s+savings|coupon(?::.*)?)$/i],
  ['fees', /^(?:fee|fees|handling(?:\s+fee)?|service\s+fee)$/i],
  ['total', /^(?:total|order\s+total|estimated\s+total|total\s+due)$/i],
];
const CODES = 'USD|CAD|AUD|NZD|SGD|JPY|KRW|TWD|HKD|EUR|GBP';
const MONEY = new RegExp(`^(?:(${CODES})\\s*)?(-|−)?\\s*(US\\$|CA\\$|A\\$|NZ\\$|S\\$|HK\\$|NT\\$|[$€£¥₩])?\\s*(-|−)?\\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.([0-9]{1,3}))?(?:\\s*(${CODES}))?$`);
const PENDING_TEXT = /calculat|updating|loading|enter\s+(?:a\s+|your\s+)?(?:shipping\s+)?address|calculated\s+at\s+next\s+step/i;

/** "$1,234.50" → { value: "1234.50", code, symbol, negative }. A word "Free" is zero. Null otherwise. */
function parseMoney(text) {
  const t = String(text || '').replace(/ /g, ' ').trim();
  if (/^free(?:\s+shipping)?!?$/i.test(t)) return { value: '0', code: null, symbol: null, negative: false };
  const m = MONEY.exec(t);
  if (!m) return null;
  const whole = m[5].replace(/,/g, '');
  return { value: m[6] ? `${whole}.${m[6]}` : whole, code: m[1] || m[7] || null, symbol: m[3] || null, negative: Boolean(m[2] || m[4]) };
}

function labelOf(cell) {
  const t = String(cell || '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
  for (const [name, re] of LABELS) if (re.test(t)) return name;
  return null;
}

/**
 * The figures in a page's visible text. Each label takes the first amount on its own line (after a
 * tab or "Label: ") or on one of the next two lines. The first occurrence of each label wins; a later
 * one that disagrees is counted (`disagreements`). Rate names between a label and its amount are skipped.
 */
function parseSummaryText(text) {
  const lines = String(text || '').slice(0, MAX_TEXT).split(/\n/).map((l) => l.replace(/ /g, ' ').trim()).filter(Boolean);
  const figures = {};
  let disagreements = 0;
  let pending = false;
  for (let i = 0; i < lines.length; i += 1) {
    const cells = lines[i].split(/\t+/).map((c) => c.trim()).filter(Boolean);
    let name = labelOf(cells[0]);
    let rest = cells.slice(1);
    if (!name) {
      const colon = /^([^:]{2,40}):\s*(.+)$/.exec(cells[0] || '');
      const trailing = /^(.{2,40}?)\s+((?:[A-Z]{3}\s*)?[-−]?\s*(?:US\$|CA\$|A\$|NZ\$|S\$|HK\$|NT\$|[$€£¥₩])\s*[0-9][0-9,]*(?:\.[0-9]{1,3})?(?:\s*[A-Z]{3})?|Free)$/i.exec(cells[0] || '');
      const split = colon || trailing;
      if (split && labelOf(split[1])) { name = labelOf(split[1]); rest = [split[2], ...rest]; }
    }
    if (!name) continue;
    const window = [...rest, ...lines.slice(i + 1, i + 3)];
    let money = null;
    for (const candidate of window) {
      if (labelOf(candidate.split(/\t+/)[0])) break;
      if (PENDING_TEXT.test(candidate)) { pending = true; break; }
      const parts = candidate.split(/\t+|:\s+/);
      money = parseMoney(parts[parts.length - 1]) || parseMoney(candidate);
      if (money) break;
    }
    if (!money) continue;
    if (!figures[name]) figures[name] = money;
    else if (figures[name].value !== money.value) disagreements += 1;
  }
  return { figures, disagreements, pending };
}

function scaled(value, places = 4) {
  const [w, f = ''] = String(value).split('.');
  return BigInt(w) * 10n ** BigInt(places) + BigInt((f + '0'.repeat(places)).slice(0, places));
}

/** subtotal + shipping + tax + fees - discount == total, when total and subtotal are read. */
function sumAgrees(figures) {
  if (!figures || !figures.total || !figures.subtotal) return null;
  let built = scaled(figures.subtotal.value);
  for (const k of ['shipping', 'tax', 'fees']) if (figures[k]) built += scaled(figures[k].value);
  if (figures.discount) built -= scaled(figures.discount.value);
  return built === scaled(figures.total.value);
}

/** The Woo blocks checkout's own cart store (CartSchema totals, store minor units), when present. */
function readWooStore(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const k of ['total_items', 'total_items_tax', 'total_fees', 'total_fees_tax', 'total_discount', 'total_discount_tax', 'total_shipping', 'total_shipping_tax', 'total_price', 'total_tax']) {
    out[k] = typeof raw[k] === 'string' && /^-?\d{1,15}$/.test(raw[k]) ? raw[k] : null;
  }
  out.currency_code = typeof raw.currency_code === 'string' && /^[A-Z]{3}$/.test(raw.currency_code) ? raw.currency_code : null;
  out.currency_minor_unit = Number.isInteger(raw.currency_minor_unit) && raw.currency_minor_unit >= 0 && raw.currency_minor_unit <= 4 ? raw.currency_minor_unit : null;
  return out;
}

function sameReading(a, b) {
  return Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The settle rule: no request in flight, no pending text, two identical readings `intervalMs` apart,
 * at most `maxMs`. Returns the last reading either way, and whether it settled.
 */
async function settle({ read, inFlight, sleep, now, intervalMs = SETTLE_INTERVAL_MS, maxMs = SETTLE_MAX_MS }) {
  const start = now();
  let previous = null;
  let reading = null;
  for (;;) {
    if (inFlight() === 0) {
      reading = await read();
      if (reading && !reading.pending && sameReading(previous, reading)) return { settled: true, ms: now() - start, reading };
      previous = reading;
    }
    if (now() - start >= maxMs) return { settled: false, ms: now() - start, reading };
    await sleep(intervalMs);
  }
}

// ── controls and the page's shape ────────────────────────────────────────────────────────────────

const CONTROL_KINDS = [
  ['marketing', /newsletter|email\s+me|text\s+me|sms|marketing|offers|news\s+and|subscribe/i],
  ['protection', /protect|insurance|route|guarantee|green\s+shipping|carbon/i],
  ['tip', /\btip\b|gratuity/i],
  ['gift', /gift/i],
  ['save_info', /save\s+(?:this|my)\s+information|remember\s+me|create\s+an?\s+account|shop\s+pay/i],
  ['terms', /terms|conditions|privacy\s+policy|agree/i],
  ['billing_same', /billing|same\s+as\s+shipping|different\s+address/i],
];

function controlKind(label) {
  for (const [kind, re] of CONTROL_KINDS) if (re.test(String(label || ''))) return kind;
  return 'other';
}

function labelHash(label) {
  return crypto.createHash('sha256').update(String(label || '').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 12);
}

/** The cheapest shipping radio among `{ index, label, checked }`; an amount in the label, or "Free". */
function pickCheapestRate(candidates) {
  let best = null;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const label = String(c && c.label || '');
    const found = /free/i.test(label) ? { value: '0' } : (label.match(/(?:[A-Z]{3}\s*)?(?:US\$|CA\$|A\$|NZ\$|S\$|HK\$|NT\$|[$€£¥₩])\s*[0-9][0-9,]*(?:\.[0-9]{1,3})?/) || []).map(parseMoney).find(Boolean);
    if (!found || !Number.isInteger(c.index)) continue;
    const cost = scaled(found.value);
    if (!best || cost < best.cost) best = { index: c.index, cost, checked: Boolean(c.checked), value: found.value, label };
  }
  return best && { index: best.index, checked: best.checked, value: best.value, label: best.label };
}

const CARD_METHOD = /credit|debit|\bcards?\b|visa|mastercard/i;
const NOT_CARD_METHOD = /paypal|klarna|afterpay|affirm|zip|sezzle|crypto|bank|cash|delivery|cod\b|apple\s+pay|google\s+pay|shop\s+pay|venmo|gift|store\s+credit|voucher|points|reward|loyalty|balance/i;

function pickCardMethod(candidates) {
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const label = String(c && c.label || '');
    if (Number.isInteger(c.index) && CARD_METHOD.test(label) && !NOT_CARD_METHOD.test(label)) return { index: c.index, checked: Boolean(c.checked), label };
  }
  return null;
}

function registrable(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  return parts.slice(-2).join('.');
}

// ── the address (location only) ──────────────────────────────────────────────────────────────────

/** Location fields only. No selector here may reach a name, email, phone or payment field. */
const ADDRESS_FIELDS = {
  country: ['select[autocomplete~="country"]', 'select[name="country"]', 'select[name$="_country"]', 'select[name$="[country]"]', 'select[id$="-country"]', 'select[id$="_country"]'],
  state: ['select[autocomplete~="address-level1"]', 'select[name="zone"]', 'select[name$="[zone]"]', 'select[name="state"]', 'select[name$="_state"]', 'select[name$="[state]"]', 'select[id$="-state"]', 'select[id$="_state"]', 'input[autocomplete~="address-level1"]', 'input[name$="_state"]', 'input[id$="-state"]'],
  postcode: ['input[autocomplete~="postal-code"]', 'input[name="postalCode"]', 'input[name="postcode"]', 'input[name$="_postcode"]', 'input[name$="[zip]"]', 'input[name="zip"]', 'input[id$="-postcode"]', 'input[id$="_postcode"]'],
  city: ['input[autocomplete~="address-level2"]', 'input[name="city"]', 'input[name$="_city"]', 'input[name$="[city]"]', 'input[id$="-city"]', 'input[id$="_city"]'],
  address_1: ['input[autocomplete~="address-line1"]', 'input[name="address1"]', 'input[name$="_address_1"]', 'input[name$="[address1]"]', 'input[id$="-address_1"]', 'input[id$="_address_1"]'],
};
const FILL_ORDER = ['country', 'state', 'postcode', 'city', 'address_1'];
const REQUIRED = ['country', 'state', 'postcode', 'city'];

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    try { if ((await locator.count()) > 0 && (await locator.isVisible())) return locator; } catch { /* next */ }
  }
  return null;
}

async function fillLocation(page, address, { sleep }) {
  const filled = {};
  for (const field of FILL_ORDER) {
    const value = address[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    const locator = await firstVisible(page, ADDRESS_FIELDS[field]);
    if (!locator) { filled[field] = false; continue; }
    try {
      const tag = String(await locator.evaluate((el) => el.tagName)).toLowerCase();
      if (tag === 'select') await locator.selectOption({ value: value.trim() }, { timeout: FIELD_TIMEOUT_MS });
      else await locator.fill(value.trim(), { timeout: FIELD_TIMEOUT_MS });
      filled[field] = true;
    } catch { filled[field] = false; }
    if (field === 'country') await sleep(1500); // forms rebuild their state list after a country change
  }
  const missing = REQUIRED.filter((f) => !filled[f]);
  return { filled, missing };
}

/**
 * Layer 1: the only click this module makes. A radio input, checked, and only if it is still the radio
 * that was picked: its label is read again in the same step and must equal `expectLabel`. Anything
 * else is refused.
 */
async function checkRadio(locator, expectLabel) {
  const seen = await locator.evaluate(RADIO_IDENTITY);
  const kind = String(seen && seen.kind || '').toLowerCase();
  if (kind !== 'input:radio') throw new Error('checkout_measure_click_refused');
  if (typeof expectLabel !== 'string' || String(seen.label) !== expectLabel) throw new Error('checkout_measure_radio_moved');
  await locator.check({ timeout: FIELD_TIMEOUT_MS });
}

/* istanbul ignore next -- runs inside the browser: the same label rule as RADIO_PROBE */
function RADIO_IDENTITY(el) {
  const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
  const node = byFor || el.closest('label') || el.parentElement;
  const label = String((node && node.innerText) || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return { kind: `${el.tagName}:${el.type || ''}`, label };
}

// ── the in-page reader (one function, one `kind` argument) ───────────────────────────────────────

/* istanbul ignore next -- runs inside the browser */
function PAGE_PROBE(kind) {
  const labelFor = (el) => {
    const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    const node = byFor || el.closest('label') || el.parentElement;
    return String((node && node.innerText) || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  };
  if (kind === 'summary') {
    let woo = null;
    try {
      const store = window.wp && window.wp.data && window.wp.data.select && window.wp.data.select('wc/store/cart');
      woo = store && store.getCartTotals ? store.getCartTotals() : null;
    } catch (e) { woo = null; }
    return { text: String((document.body && document.body.innerText) || '').slice(0, 40000), woo };
  }
  if (kind === 'controls') {
    const boxes = Array.from(document.querySelectorAll('input[type="checkbox"],[role="switch"]')).slice(0, 40)
      .map((el) => ({ type: 'checkbox', label: labelFor(el), checked: Boolean(el.checked || el.getAttribute('aria-checked') === 'true') }));
    const groups = {};
    for (const el of Array.from(document.querySelectorAll('input[type="radio"]'))) { const g = groups[el.name || '_'] || (groups[el.name || '_'] = { type: 'radio_group', count: 0, label: labelFor(el) }); g.count += 1; }
    const buttons = Array.from(document.querySelectorAll('button,input[type="submit"],[role="button"]')).slice(0, 80)
      .map((el) => String(el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60));
    const country = document.querySelector('select[autocomplete~="country"],select[name*="country" i]');
    return { boxes, groups: Object.values(groups).slice(0, 20), buttons, card_number_on_page: Boolean(document.querySelector('input[autocomplete="cc-number"]')), landed_country: country ? String(country.value || '') : null };
  }
  return null;
}

/* istanbul ignore next -- runs inside the browser, on the SAME locator that `checkRadio` clicks */
function RADIO_PROBE(elements, kind) {
  const labelFor = (el) => {
    const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    const node = byFor || el.closest('label') || el.parentElement;
    return String((node && node.innerText) || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  };
  const keep = (el) => {
    if (kind === 'rates') {
      const scope = el.closest('[id*="shipping" i],[class*="shipping" i],[aria-label*="shipping" i],[id*="delivery" i],[class*="delivery" i]');
      return /shipping|delivery|rate/i.test(el.name || '') || Boolean(scope && !/payment/i.test(String(scope.id) + String(scope.className)));
    }
    if (/shipping|delivery|rate/i.test(el.name || '')) return false;
    return /payment|gateway/i.test((el.name || '') + (el.id || '')) || Boolean(el.closest('[id*="payment" i],[class*="payment" i]'));
  };
  return elements.map((el, index) => ({ el, index })).filter(({ el }) => keep(el))
    .map(({ el, index }) => ({ index, label: labelFor(el), checked: Boolean(el.checked) }));
}

const RADIOS = 'input[type="radio"]';

/** The landed page is the target's store: the same host, or its www / apex twin. */
function sameStore(landed, target) {
  const bare = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
  return Boolean(landed) && bare(landed) === bare(target);
}

/**
 * Only plain product links: a Shopify cart permalink `/cart/<variant>:<qty>[,...]` with no query, or a
 * Woo checkout link `/checkout-link/?products=<id>:<qty>[,...]` with no other parameter. Anything else
 * (an email, an address, a discount or a payment choice riding the link) is refused.
 */
function targetRefusal(target) {
  const params = [...target.searchParams.keys()];
  if (/^\/cart\/\d{1,20}:\d{1,2}(?:,\d{1,20}:\d{1,2}){0,4}\/?$/.test(target.pathname)) return params.length ? 'query_not_allowed' : null;
  if (/^\/checkout-link\/?$/.test(target.pathname)) {
    if (params.length !== 1 || params[0] !== 'products') return 'query_not_allowed';
    return /^\d{1,20}:\d{1,2}(?:,\d{1,20}:\d{1,2}){0,4}$/.test(target.searchParams.get('products')) ? null : 'products_malformed';
  }
  return 'path_not_a_product_link';
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────

function createCheckoutMeasure({
  playwright,
  validateUrl = validatePublicBrowserUrl,
  connectProxyFactory = createPublicOnlyConnectProxy,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  async function measure({ url, address, mode, allowlist }) {
    const result = { mode, code: null, stage: 'start', host: null, store_cart_maybe_created: false };
    let target;
    try { target = new URL(url); } catch { return { ...result, code: 'invalid_url' }; }
    if (target.protocol !== 'https:' || target.username || target.password || target.hash) return { ...result, code: 'invalid_url' };
    if (targetRefusal(target)) return { ...result, code: 'invalid_target' };
    result.host = target.hostname;
    if (!(await validateUrl(target.toString())).ok) return { ...result, code: 'host_not_public' };
    let browser; let connectProxy; let context;
    let inFlight = 0;
    let gate;
    try { gate = createRequestGate({ mode, allowlist, onBlock: () => { context && context.close().catch(() => {}); } }); } catch (e) {
      return { ...result, code: String(e && e.message).replace(/^checkout_measure_/, '') };
    }
    const readings = {};
    try {
      connectProxy = connectProxyFactory();
      const proxy = await connectProxy.start();
      if (!proxy || !proxy.server) throw new Error('public_connect_proxy_unavailable');
      browser = await playwright.chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'], proxy });
      context = await browser.newContext({ serviceWorkers: 'block', userAgent: DECLARED_USER_AGENT, acceptDownloads: false });
      await context.route('**/*', async (route) => {
        const request = route.request();
        if (!(await validateUrl(request.url())).ok) return route.abort('blockedbyclient');
        let postData = null;
        try { postData = request.postData(); } catch { postData = null; }
        if (gate.decide({ method: request.method(), url: request.url(), postData }) !== 'continue') return route.abort('blockedbyclient');
        return route.continue();
      });
      let websockets = 0;
      if (typeof context.routeWebSocket === 'function') await context.routeWebSocket(/.*/, (ws) => { websockets += 1; ws.close(); });
      context.on('request', (r) => { if (['xhr', 'fetch'].includes(r.resourceType())) inFlight += 1; });
      const done = (r) => { if (['xhr', 'fetch'].includes(r.resourceType())) inFlight = Math.max(0, inFlight - 1); };
      context.on('requestfinished', done);
      context.on('requestfailed', done);
      const page = await context.newPage();
      page.on('dialog', (d) => d.dismiss().catch(() => {}));
      let popups = 0;
      context.on('page', (other) => { if (other !== page) { popups += 1; other.close().catch(() => {}); } });
      const read = async () => {
        const raw = await page.evaluate(PAGE_PROBE, 'summary');
        const parsed = parseSummaryText(raw && raw.text);
        return { figures: parsed.figures, disagreements: parsed.disagreements, pending: parsed.pending, woo: readWooStore(raw && raw.woo) };
      };
      const settled = () => settle({ read, inFlight: () => inFlight, sleep, now });

      result.stage = 'open';
      await page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      result.store_cart_maybe_created = true;
      result.landed_host = new URL(page.url()).hostname;
      if (!sameStore(result.landed_host, target.hostname)) { result.code = 'landed_off_host'; return finish(); }
      if (/\/(?:account|login|signin|sign_in|challenge)(?:\/|$)/i.test(new URL(page.url()).pathname)) { result.code = 'landed_on_login'; return finish(); }
      const first = await page.evaluate(PAGE_PROBE, 'controls');
      result.landed_country = first && /^[A-Z]{2}$/.test(first.landed_country || '') ? first.landed_country : null;

      result.stage = 'address';
      const location = await fillLocation(page, address, { sleep });
      result.address_filled = location.filled;
      if (location.missing.length) { result.code = 'address_form_unavailable'; result.address_missing = location.missing; return finish(); }

      result.stage = 'rate';
      await settled();
      const rates = await page.locator(RADIOS).evaluateAll(RADIO_PROBE, 'rates');
      result.rates_seen = Array.isArray(rates) ? rates.length : 0;
      const pick = pickCheapestRate(rates);
      if (pick) {
        if (!pick.checked) await checkRadio(page.locator(RADIOS).nth(pick.index), pick.label);
        result.rate_picked = { value: pick.value, was_default: pick.checked };
      }

      result.stage = 'read_a';
      const a = await settled();
      readings.a = { settled: a.settled, ms: a.ms, ...(a.reading || {}), sum_agrees: sumAgrees(a.reading && a.reading.figures) };

      result.stage = 'shape';
      const controls = await page.evaluate(PAGE_PROBE, 'controls');
      result.controls = {
        checkboxes: (controls && controls.boxes || []).map((b) => ({ kind: controlKind(b.label), label_hash: labelHash(b.label), checked: Boolean(b.checked) })),
        radio_groups: (controls && controls.groups || []).map((g) => ({ kind: controlKind(g.label), count: g.count })),
      };
      const frameHosts = new Set();
      for (const frame of page.frames()) {
        try { const h = new URL(frame.url()).hostname; if (h && h !== result.landed_host) frameHosts.add(registrable(h)); } catch { /* about:blank */ }
      }
      result.shape = {
        frame_domains: [...frameHosts].sort().slice(0, 8),
        card_number_on_page: Boolean(controls && controls.card_number_on_page),
        submit_controls: (controls && controls.buttons || []).filter((t) => SUBMIT_LABEL.test(t)).length,
      };

      result.stage = 'method';
      const methods = await page.locator(RADIOS).evaluateAll(RADIO_PROBE, 'methods');
      const card = pickCardMethod(methods);
      result.card_method = card ? (card.checked ? 'default' : 'selected') : 'not_found';
      if (card && !card.checked) await checkRadio(page.locator(RADIOS).nth(card.index), card.label);

      result.stage = 'read_b';
      const b = await settled();
      readings.b = { settled: b.settled, ms: b.ms, ...(b.reading || {}), sum_agrees: sumAgrees(b.reading && b.reading.figures) };
      result.changed_after_method = Boolean(readings.a && readings.b) && !sameReading(readings.a.figures, readings.b.figures);
      result.websockets_closed = websockets;
      result.popups_closed = popups;
      result.stage = 'done';
      return finish();
    } catch (error) {
      result.code = gate.blocked ? 'blocked_request' : (/timeout/i.test(String(error && error.message)) ? `${result.stage}_timeout` : `${result.stage}_error`);
      if (String(error && error.message) === 'checkout_measure_click_refused') result.code = 'click_refused';
      if (String(error && error.message) === 'checkout_measure_radio_moved') result.code = 'radio_moved';
      return finish();
    } finally {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await connectProxy?.close().catch(() => {});
    }

    function finish() {
      if (gate.blocked) result.code = 'blocked_request';
      return { ...result, readings, requests: gate.summary() };
    }
  }
  return { measure };
}

module.exports = {
  ADDRESS_FIELDS, DECLARED_USER_AGENT, MODES, PAGE_PROBE, RADIO_IDENTITY, RADIO_PROBE, SUBMIT_LABEL,
  allowlistKeyRefusal, checkRadio, controlKind, createCheckoutMeasure, createRequestGate, fillLocation, isKnownSubmit, isSubmitOperation,
  requestParts, sameStore, submitReason, targetRefusal,
  labelHash, normalizePath, parseMoney, parseSummaryText, pickCardMethod, pickCheapestRate,
  readWooStore, requestKey, settle, sumAgrees,
};
