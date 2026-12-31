'use strict';

// Offline by default. Feed import is separate from the process-owned
// approval snapshot. A digest says nothing about provenance or translation
// quality. The reviewer must verify both before pinning a complete feed.
const { translationGate } = require('./catalogTranslationValidation');
const { enrichCatalogSkus } = require('./catalogSkuEnrichment');
const { createCatalogProductEvidence } = require('./catalogProductEvidence');
const { isTestMerchantId, TEST_STORE_DOMAIN_PREFIXES } = require('./testMerchantPolicy');

const {isProxy} = require('node:util').types;
const reviewed = new WeakMap();
const fail = () => { throw new TypeError('catalog evidence review unavailable'); };

// Freezing alone permits inherited fields, getters and proxy objects.
function frozenShape(value, keys) {
  if (!value || typeof value !== 'object' || isProxy(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      !Object.isFrozen(value) || Reflect.ownKeys(value).length !== keys.length) fail();
  for (const key of keys) dataField(value,key);
}
function dataField(object, key) {
  const d = Object.getOwnPropertyDescriptor(object,key);
  if (!d || !d.enumerable || !Object.hasOwn(d,'value')) fail();
}
function frozenArray(list, max) {
  if (!list || isProxy(list) || !Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype ||
      !Object.isFrozen(list) || list.length > max || Reflect.ownKeys(list).length !== list.length+1) fail();
  for (let i=0;i<list.length;i++) dataField(list,i);
}

function validHost(host) {
  return typeof host === 'string' && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) &&
    !TEST_STORE_DOMAIN_PREFIXES.some(prefix => host.startsWith(prefix));
}
function validListing(url, host) {
  // Require the seller's original listing and an explicit single variant.
  // No redirect, tracking or loose substring comparison.
  return typeof url === 'string' && url.length <= 2048 &&
    url.startsWith('https://' + host + '/') &&
    /^\/(?:[a-zA-Z0-9_-]+\/)*products\/[a-zA-Z0-9_-]+\?variant=[1-9][0-9]*$/.test(url.slice(host.length+8));
}

function createReviewedSkuLookup({canonical, translations, readApproval, readValidation, readSkuFacts, searchReviewId, now = Date.now}) {
  if (typeof readApproval !== 'function' || typeof now !== 'function') fail();
  const review = readApproval();
  frozenShape(review,['active','purpose','review_id','store_host','authority','listings']);
  const {authority, store_host:host} = review;
  frozenShape(authority,['merchant_id','platform','market','currency','revision','enabled','locales',
    'valid_from','expires_at','canonical_sha256','translations_sha256']);
  frozenArray(authority.locales,4);
  frozenArray(review.listings,20000);
  const serving = searchReviewId !== undefined;
  if (serving && review.review_id !== searchReviewId) fail();
  if (review.active !== true || review.purpose !== (serving ? 'catalog_search_v1' : 'offline_catalog_evaluation') ||
      typeof review.review_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(review.review_id) ||
      !validHost(host) || typeof authority.merchant_id !== 'string' ||
      isTestMerchantId(authority.merchant_id) || isTestMerchantId(authority.merchant_id.toLowerCase())) fail();
  const built = enrichCatalogSkus({canonical, translations, authority, now:now()});
  const listings = new Map(), unique = new Set();
  if (!built.stats.canonical || review.listings.length !== built.stats.canonical) fail();
  for (const item of review.listings) {
    frozenShape(item,['sku_key','canonical_url']);
    if (typeof item.sku_key !== 'string' ||
        listings.has(item.sku_key) || !validListing(item.canonical_url,host) ||
        unique.has(item.canonical_url)) fail();
    listings.set(item.sku_key, item.canonical_url);
    unique.add(item.canonical_url);
  }
  for (let i=0;i<canonical.length;i++) {
    const r = canonical[i];
    if (!listings.get(r.sku_key)?.endsWith('?variant='+r.source_variant_id)) fail();
  }
  const gate = translationGate({review, built, readValidation, readSkuFacts, serving, now});
  const index = createCatalogProductEvidence(built);
  // A replacement approval always requires rebuilding, even for the same
  // revision. If the provider fails or revokes the snapshot, retire this index.
  let retired = false;
  const current = () => {
    if (retired) return false;
    try {
      const time = now();
      if (Number.isSafeInteger(time) && time >= authority.valid_from &&
          time < authority.expires_at && readApproval() === review && gate.current(time)) return true;
    } catch { /* Retire on unavailable authorization. */ }
    retired = true;
    return false;
  };
  const lookup = (parsed,scope) => {
    if (!current()) return [];
    const result = index(parsed,scope).filter(gate.permits);
    for (const entry of result) {
      reviewed.set(entry, {current, host, url:listings.get(entry.sku_key)});
    }
    return result;
  };
  return Object.freeze(Object.assign(lookup,{stats:built.stats, validation:gate.stats}));
}

function approvedStore(entry) {
  const pin = reviewed.get(entry);
  return pin?.current() ? pin.host : null;
}

function approvedListing(entry,row) {
  const pin = reviewed.get(entry);
  return !!pin && pin.current() && row.store_bound === true &&
    row.canonical_url === pin.url && row.product_url === pin.url &&
    (row.pivota_canonical_url == null || row.pivota_canonical_url === pin.url);
}

module.exports = {createReviewedSkuLookup, approvedStore, approvedListing};
