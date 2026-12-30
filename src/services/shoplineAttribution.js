'use strict';

// Dedicated destination validation and UTM attribution for Agent-scoped SHOPLINE links.
// Kept separate from src/services/recallStoredSource.js so global link rules stay strict
// while SHOPLINE destinations preserve valid commerce parameters (SKU, variant, market,
// language, raw query escaping, and fragment) and carry exactly one trusted `utm_source`.

const { isIP } = require('node:net');
const { parsePublicHttpUrl } = require('./publicUrlFetch');

const AGENT_SLUG_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_URL_LENGTH = 2048;

// Safe storefront parameters that may survive onto a rendered SHOPLINE product link.
// Never relax globally; unknown tracking or signed-URL parameters are rejected or stripped.
const ALLOWED_COMMERCE_PARAMS = new Set([
  'sku',
  'variant',
  'variant_id',
  'market',
  'country',
  'lang',
  'language',
  'locale',
  'currency',
  'color',
  'colour',
  'size',
  'option',
  'style',
  'model',
  'pack',
  'qty',
  'quantity',
]);

// Unique commerce selector keys: repeated keys in one URL are ambiguous and refused.
const UNIQUE_COMMERCE_PARAMS = new Set([
  'sku',
  'variant',
  'variant_id',
  'market',
  'country',
  'lang',
  'language',
  'locale',
  'currency',
]);

// Tracking parameters stripped before stamping the single trusted `utm_source`.
const STRIPPED_TRACKING_PARAM_RE = /^(?:utm_[a-z0-9_-]*|gclid|fbclid|msclkid|ttclid|yclid|mc_cid|mc_eid|aff_id|affiliate_id|click_id|clickid|ref|referrer|pvt_click_id|shcgid|shclid)$/i;

// Redirector or signed-URL parameters that must never appear on a SHOPLINE PDP destination.
const FORBIDDEN_PARAM_RE = /^(?:redirect|redirect_url|return_to|next|url|target|dest|destination|murl|goto|u|x-amz-signature|x-amz-algorithm|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-algorithm|x-goog-credential|signature|expires|sig|token|ticket|awsaccesskeyid|googleaccessid|selling_plan)$/i;

const FORBIDDEN_PATH_RE = /\/(?:cart|checkout[s]?|account|orders?|sessions?|payments?|login|token|admin|private|redirect|out|click|track|r)(?:\/|$)/i;
const URL_VALUE_RE = /^(?:https?:|\/\/|javascript:|data:|vbscript:)/i;

function foldHost(host) {
  return String(host || '').toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
}

function safeDecode(raw) {
  try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return null; }
}

/**
 * Extract unique commerce selector and scope query values (`sku`, `variant`, `variant_id`,
 * `market`, `country`, `currency`) from a URL.
 * Returns null if the URL is malformed or contains duplicate keys.
 */
function extractCommerceSelectors(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = beforeHash.indexOf('?');
  const rawQuery = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : '';
  const selectors = {};
  if (!rawQuery) return selectors;
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    const decodedKey = safeDecode(rawKey);
    const decodedVal = safeDecode(rawVal);
    if (decodedKey === null || decodedVal === null) return null;
    const lowerKey = decodedKey.toLowerCase();
    if (lowerKey === 'sku' || lowerKey === 'variant' || lowerKey === 'variant_id'
        || lowerKey === 'market' || lowerKey === 'country' || lowerKey === 'currency') {
      if (Object.hasOwn(selectors, lowerKey)) return null;
      const trimmed = decodedVal.trim();
      if (!trimmed) return null;
      selectors[lowerKey] = trimmed;
    }
  }
  return selectors;
}

/**
 * Verify that any explicit `market`, `country`, or `currency` query parameters on a destination URL
 * match the verified serving market and currency. Returns false on any contradiction or malformed query.
 */
function destinationMatchesScope(rawUrl, market, currency) {
  if (!rawUrl) return true;
  const selectors = extractCommerceSelectors(rawUrl);
  if (!selectors) return false;
  const expectedMarket = typeof market === 'string' ? market.trim().toUpperCase() : '';
  const expectedCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (selectors.market !== undefined && (!expectedMarket || selectors.market.toUpperCase() !== expectedMarket)) {
    return false;
  }
  if (selectors.country !== undefined && (!expectedMarket || selectors.country.toUpperCase() !== expectedMarket)) {
    return false;
  }
  if (selectors.currency !== undefined && (!expectedCurrency || selectors.currency.toUpperCase() !== expectedCurrency)) {
    return false;
  }
  return true;
}

function hasOptionSelector(rawUrl) {
  const selectors = extractCommerceSelectors(rawUrl);
  if (!selectors) return false;
  return selectors.sku !== undefined || selectors.variant !== undefined || selectors.variant_id !== undefined;
}

/**
 * Compute a canonical comparison key for a validated SHOPLINE URL independent of tracking
 * parameters, query parameter order, host casing, and fragments. Used to detect duplicate or
 * colliding option destinations across live and stored candidates.
 */
function canonicalDestinationKey(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = beforeHash.indexOf('?');
  const rawQuery = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : '';
  const entries = [];
  if (rawQuery) {
    for (const part of rawQuery.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const rawKey = eq >= 0 ? part.slice(0, eq) : part;
      const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
      const decodedKey = safeDecode(rawKey);
      const decodedVal = safeDecode(rawVal);
      if (decodedKey === null || decodedVal === null) return null;
      const lowerKey = decodedKey.toLowerCase();
      if (STRIPPED_TRACKING_PARAM_RE.test(lowerKey)) continue;
      entries.push([lowerKey, decodedVal.trim()]);
    }
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const queryStr = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${parsed.origin.toLowerCase()}${parsed.pathname}${queryStr ? '?' + queryStr : ''}`;
}

/**
 * Validate a SHOPLINE merchant destination URL (stored or live) against the merchant's domain.
 * Preserves raw path, allowlisted commerce parameters with their original percent-encoding, and
 * safe `#fragment`. Strips prior `utm_*` and tracking parameters. Rejects open redirects,
 * signed URLs, duplicate selector parameters, non-HTTPS, cross-domain hosts, and dangerous paths/fragments.
 */
function validateShoplineDestination(merchantDomain, rawUrl) {
  if (typeof merchantDomain !== 'string' || !merchantDomain.trim()
      || typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_URL_LENGTH
      || /[\\\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return null;
  }
  let url;
  try { url = parsePublicHttpUrl(rawUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = foldHost(url.hostname);
  const expected = foldHost(merchantDomain);
  if (!host || !expected || isIP(host) || !host.includes('.') || host !== expected) return null;

  const path = url.pathname
    .replace(/%3f(?:utm_|gclid(?:%3d|=))[\s\S]*$/i, '')
    .replace(/;(?:jsessionid|sid)=[^/;]*/gi, '')
    .replace(/\/ref=[^/]*(?=\/|$)/gi, '');
  if (!path.replace(/\/+$/, '') || path.startsWith('//') || FORBIDDEN_PATH_RE.test(path)) return null;
  const decodedPath = safeDecode(path);
  if (decodedPath === null || /[\\\x00-\x1f\x7f]/.test(decodedPath) || FORBIDDEN_PATH_RE.test(decodedPath)) return null;

  // Validate fragment: keep safe anchors (e.g. `#size-s`), reject hashbang/SPA redirects or URL payloads.
  const hashIdx = rawUrl.indexOf('#');
  const rawHash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  if (rawHash) {
    if (/^#[!/]/.test(rawHash) || /[\x00-\x1f\x7f\s\\]/.test(rawHash)) return null;
    const decodedHash = safeDecode(rawHash.slice(1));
    if (decodedHash === null || URL_VALUE_RE.test(decodedHash.trim())) return null;
  }

  // Parse raw query pairs to preserve original escaping without URLSearchParams re-encoding.
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = beforeHash.indexOf('?');
  const rawQuery = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : '';
  const keptPairs = [];
  const seenUnique = new Set();
  if (rawQuery) {
    for (const part of rawQuery.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const rawKey = eq >= 0 ? part.slice(0, eq) : part;
      const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
      const decodedKey = safeDecode(rawKey);
      const decodedVal = safeDecode(rawVal);
      if (decodedKey === null || decodedVal === null) return null;
      const lowerKey = decodedKey.toLowerCase();
      if (FORBIDDEN_PARAM_RE.test(lowerKey)) return null;
      if (URL_VALUE_RE.test(decodedVal.trim())) return null;
      if (STRIPPED_TRACKING_PARAM_RE.test(lowerKey)) continue;
      if (!ALLOWED_COMMERCE_PARAMS.has(lowerKey)) continue;
      if (/[\x00-\x1f\x7f]/.test(decodedVal)) return null;
      if (UNIQUE_COMMERCE_PARAMS.has(lowerKey)) {
        if (seenUnique.has(lowerKey) || !decodedVal.trim()) return null;
        seenUnique.add(lowerKey);
      }
      keptPairs.push(eq >= 0 ? `${rawKey}=${rawVal}` : rawKey);
    }
  }

  const rebuilt = `${url.origin}${path}${keptPairs.length ? '?' + keptPairs.join('&') : ''}${rawHash}`;
  return rebuilt.length <= MAX_URL_LENGTH ? rebuilt : null;
}

/**
 * Render the final outbound SHOPLINE URL with all prior `utm_source` parameters replaced by
 * exactly one trusted Agent slug. Returns null if the destination or slug is invalid.
 */
function renderAttributedShoplineUrl(merchantDomain, rawUrl, trustedSlug) {
  if (typeof trustedSlug !== 'string' || !AGENT_SLUG_RE.test(trustedSlug)) return null;
  const cleaned = validateShoplineDestination(merchantDomain, rawUrl);
  if (!cleaned) return null;
  const hashIdx = cleaned.indexOf('#');
  const base = hashIdx >= 0 ? cleaned.slice(0, hashIdx) : cleaned;
  const hash = hashIdx >= 0 ? cleaned.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  const rendered = `${base}${sep}utm_source=${trustedSlug}${hash}`;
  return rendered.length <= MAX_URL_LENGTH ? rendered : null;
}

/**
 * Helper for Pivota redirect wrappers (e.g. `/r?token=...`): stamps the validated inner merchant
 * destination with the trusted slug BEFORE building the redirect URL, and verifies the redirect
 * URL does not append a conflicting `utm_source`, break HTTPS, or leak an open redirect.
 */
function preserveShoplineAttributionInRedirect({ destinationUrl, merchantDomain, slug, buildRedirectUrl, allowedRedirectHosts }) {
  const attributedDestination = renderAttributedShoplineUrl(merchantDomain, destinationUrl, slug);
  if (!attributedDestination || typeof buildRedirectUrl !== 'function') return null;
  const redirectUrl = buildRedirectUrl(attributedDestination);
  if (typeof redirectUrl !== 'string' || !redirectUrl || redirectUrl.length > MAX_URL_LENGTH
      || /[\\\s\x00-\x1f\x7f]/.test(redirectUrl)) return null;
  let parsed;
  try { parsed = parsePublicHttpUrl(redirectUrl); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (Array.isArray(allowedRedirectHosts) && allowedRedirectHosts.length) {
    const allowed = new Set(allowedRedirectHosts.map(h => String(h || '').toLowerCase()));
    if (!allowed.has(host)) return null;
  }
  // Never append a second utm_source onto the redirect wrapper itself.
  if (parsed.searchParams.has('utm_source')) return null;
  return { destination_url: attributedDestination, redirect_url: redirectUrl };
}

module.exports = {
  AGENT_SLUG_RE,
  ALLOWED_COMMERCE_PARAMS,
  extractCommerceSelectors,
  destinationMatchesScope,
  hasOptionSelector,
  canonicalDestinationKey,
  validateShoplineDestination,
  renderAttributedShoplineUrl,
  preserveShoplineAttributionInRedirect,
};
