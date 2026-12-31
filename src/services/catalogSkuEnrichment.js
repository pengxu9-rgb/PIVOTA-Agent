'use strict';

// Offline, one seller and one visibility scope per build. The caller supplies
// the current, independently approved authority and the evaluation time from
// trusted process state. Never derive those pins from an incoming feed, take
// them from a tool call, or reuse results after expiry/revocation. Hashes bind
// content; they do not establish seller ownership, approval or availability.
const {createHash} = require('node:crypto');
const {optionText} = require('./catalogLanguageBridge');
const {isProxy} = require('node:util').types;
const LOCALE = Object.freeze({
  'zh-Hans': /\p{sc=Han}/u,
  'zh-Hant': /\p{sc=Han}/u,
  ja: /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u,
  ko: /\p{sc=Hangul}/u,
});
const SCOPE = ['merchant_id','platform','market','currency','revision'];
const KEYS = [...SCOPE,'product_key','sku_key','source_product_id','source_variant_id'];
const CANONICAL = [...KEYS,'title','brand'];
const TRANSLATED = [...KEYS,'canonical_digest','locale','native_title'];
const AUTHORITY = [...SCOPE,'enabled','valid_from','expires_at','locales','canonical_sha256','translations_sha256'];
const MAX_ROWS = 20000;
const id = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,254}$/.test(v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const timestamp = v => Number.isSafeInteger(v) && v >= 0;
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 512 &&
  v === v.trim() && !/\p{C}/u.test(v);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function check(ok, reason) {
  if (!ok) throw new TypeError('catalog enrichment: ' + reason);
}

// Only plain data. No inherited approval, custom serialization or values
// that can change between the digest check and publication of the record.
function fields(input, keys) {
  check(input && typeof input === 'object' && !isProxy(input) &&
    [Object.prototype,null].includes(Object.getPrototypeOf(input)), 'invalid object');
  const own = Reflect.ownKeys(input);
  check(own.length <= keys.length && own.every(k => keys.includes(k)), 'unexpected field');
  const result = Object.create(null);
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(input,key);
    if (key === 'brand' && !d) continue;
    check(d && d.enumerable && Object.hasOwn(d,'value'), 'invalid field');
    result[key] = d.value;
  }
  return result;
}

function list(input, max, fn) {
  check(!isProxy(input) && Array.isArray(input) && input.length <= max &&
    Reflect.ownKeys(input).length === input.length + 1, 'invalid list');
  const rows = [];
  for (let i = 0; i < input.length; i++) {
    const d = Object.getOwnPropertyDescriptor(input,i);
    check(d && d.enumerable && Object.hasOwn(d,'value'), 'invalid list entry');
    rows.push(fn(d.value));
  }
  return rows;
}

// The review pin covers the full translated title. Additionally refuse a
// negated option if the reader could mistake its projected word for a
// positive attribute. Don't strip negation or infer the opposite option.
function negatedOption(title) {
  const normalized = title.normalize('NFKC');
  const mapped = value => optionText(value) !== value;
  for (const [,word] of normalized.matchAll(/(?:不含|不带|不帶|不要|不接受|没有|沒有|無|无)\s*(\p{L}+)/gu)) {
    if (mapped(word)) return true;
  }
  for (const [,word] of normalized.matchAll(/(\p{L}+?)\s*(?:なし|無し|除外|以外|아닌|없는|제외|없이)/gu)) {
    if (mapped(word)) return true;
  }
  return false;
}

function readRow(input, keys) {
  const row = fields(input, keys);
  check(KEYS.every(k => id(row[k])) && row.platform === 'shopify' &&
    /^[A-Z]{2}$/.test(row.market) && /^[A-Z]{3}$/.test(row.currency) &&
    /^[1-9][0-9]*$/.test(row.source_variant_id) && !row.sku_key.toLowerCase().endsWith('::canonical'),
    'invalid SKU identity');
  if (keys === CANONICAL) {
    row.brand ??= null;
    check(text(row.title) && !/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(row.title) &&
      (row.brand === null || text(row.brand)), 'invalid canonical text');
  } else {
    check(digest(row.canonical_digest) && typeof row.locale === 'string' &&
      Object.hasOwn(LOCALE,row.locale) && text(row.native_title) && LOCALE[row.locale].test(row.native_title) &&
      (row.locale === 'ko' || !/\p{sc=Hangul}/u.test(row.native_title)) &&
      (!row.locale.startsWith('zh-') || !/[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(row.native_title)) &&
      !negatedOption(row.native_title),
      'invalid localized text');
  }
  return row;
}

// Stable across JSON property order and input order. Duplicate rows still
// contribute separate digests and are independently rejected by the join.
const rowHash = (row, keys) => hash([keys === CANONICAL ? 'sku-v1' : 'translation-v1', ...keys.map(k => row[k])]);
const feedHash = hashes => hash(['sku-feed-v1', hashes.sort()]);

function canonicalDigest(row) {
  return rowHash(readRow(row,CANONICAL),CANONICAL);
}

function feedDigest(rows) {
  return feedHash(list(rows, MAX_ROWS * 4, input => {
    check(input && typeof input === 'object' && !isProxy(input), 'invalid feed entry');
    const keys = Object.hasOwn(input,'locale') ? TRANSLATED : CANONICAL;
    return rowHash(readRow(input,keys),keys);
  }));
}

function enrichCatalogSkus(input) {
  const {authority, canonical, translations, now} = fields(input,['authority','canonical','translations','now']);
  const auth = fields(authority,AUTHORITY);
  const {market,currency,revision} = auth;
  check(auth.enabled === true && auth.platform === 'shopify' && SCOPE.every(k => id(auth[k])) &&
    /^[A-Z]{2}$/.test(market) && /^[A-Z]{3}$/.test(currency) &&
    timestamp(now) && timestamp(auth.valid_from) && timestamp(auth.expires_at) &&
    auth.valid_from <= now && now < auth.expires_at &&
    digest(auth.canonical_sha256) && digest(auth.translations_sha256), 'authority rejected');
  const locales = list(auth.locales,4, lang => {
    check(typeof lang === 'string' && Object.hasOwn(LOCALE,lang), 'invalid locale scope');
    return lang;
  });
  check(locales.length && new Set(locales).size === locales.length, 'invalid locale scope');

  const scoped = (raw,keys) => {
    const row = readRow(raw,keys);
    check(SCOPE.every(k => row[k] === auth[k]), 'scope mismatch');
    return row;
  };
  const skus = new Map(), variants = new Set(), products = new Map(), parents = new Map();
  const canonicalPins = list(canonical,MAX_ROWS, raw => {
    const row = scoped(raw,CANONICAL);
    const {product_key: product, source_product_id: parent, sku_key: sku, source_variant_id: variant} = row;
    check(!skus.has(sku) && !variants.has(variant) &&
      (!products.has(product) || products.get(product) === parent) &&
      (!parents.has(parent) || parents.get(parent) === product), 'ambiguous SKU');
    const pin = rowHash(row,CANONICAL);
    skus.set(sku,{row,pin,titles:{}});
    variants.add(variant);
    products.set(product,parent);
    parents.set(parent,product);
    return pin;
  });
  check(feedHash(canonicalPins) === auth.canonical_sha256, 'canonical feed mismatch');

  const owners = new Map();
  const byLocale = Object.fromEntries(locales.map(lang => [lang,0]));
  const translationPins = list(translations,skus.size * locales.length, raw => {
    const tr = scoped(raw,TRANSLATED);
    const entry = skus.get(tr.sku_key);
    check(locales.includes(tr.locale) && entry && entry.pin === tr.canonical_digest &&
      KEYS.every(k => tr[k] === entry.row[k]), 'unbound translation');
    const normalized = tr.native_title.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
    check(!Object.hasOwn(entry.titles,tr.locale) &&
      (!owners.has(normalized) || owners.get(normalized) === tr.sku_key), 'ambiguous translation');
    owners.set(normalized,tr.sku_key);
    entry.titles[tr.locale] = tr.native_title;
    byLocale[tr.locale]++;
    return rowHash(tr,TRANSLATED);
  });
  check(feedHash(translationPins) === auth.translations_sha256, 'translation feed mismatch');

  // An approved partial feed is useful. Never synthesize absent languages,
  // or permit a damaged feed to create uniqueness by losing a sibling.
  const records = [];
  const coverage = new Map();
  for (const key of [...skus.keys()].sort()) {
    const {row,titles} = skus.get(key);
    const languages = Object.keys(titles).sort().join('|');
    // Even an explicitly approved partial feed must cover all siblings of
    // a given parent in each included language, or it may invent a singleton.
    check(!coverage.has(row.product_key) || coverage.get(row.product_key) === languages,
      'incomplete sibling coverage');
    coverage.set(row.product_key,languages);
    if (languages) records.push(Object.freeze({...row,titles:Object.freeze(titles)}));
  }
  const stats = Object.freeze({canonical:skus.size, enriched:records.length,
    untranslated:skus.size-records.length, translations:translationPins.length,
    byLocale:Object.freeze(byLocale)});
  return Object.freeze({market,currency,revision,records:Object.freeze(records),stats});
}

module.exports = {enrichCatalogSkus,canonicalDigest,feedDigest};
