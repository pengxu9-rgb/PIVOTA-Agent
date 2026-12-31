'use strict';

const { isIP } = require('node:net');
const { isSandbox } = require('../config/platform');
const { resolveSearchQueryMaxChars } = require('../findProductsMulti/queryLengthLimit');
const { resolveServingCurrency } = require('./buyerMarket');
const { parsePublicHttpUrl } = require('./publicUrlFetch');
const { listingParams } = require('./recallListing');

function productLink(domain, page) {
  if (typeof domain !== 'string'
      || typeof page !== 'string' || page.length > 2048 || /[\\\s\x00-\x1f\x7f]/.test(page)) return null;
  let url;
  try { url = parsePublicHttpUrl(page); } catch { return null; }
  const host = url.hostname.replace(/^www\./, '');
  if (url.protocol !== 'https:' || url.port || url.href.length > 2048 || isIP(host) || !host.includes('.')
      || !url.pathname.replace(/\/+$/, '') || /^#[!/]/.test(url.hash)
      || host !== domain.toLowerCase().replace(/^www\./, '')) return null;
  // Keep the escaped product path intact. Never decode a delimiter into a new route.
  const path = url.pathname
    .replace(/%3f(?:utm_|gclid(?:%3d|=))[\s\S]*$/i, '')
    .replace(/;(?:jsessionid|sid)=[^/;]*/gi, '')
    .replace(/\/ref=[^/]*(?=\/|$)/gi, '');
  if (!path.replace(/\/+$/, '') || path.startsWith('//')) return null;
  url.pathname = path;
  const listing = listingParams(host, url);
  if (!listing) return null;
  // A storefront variant travels separately for dedupe and live reads. Never
  // infer it from the feed SKU or publish it as part of the listing link.
  if (url.searchParams.has('selling_plan')) return null;
  const isProductRoute = /\/products\/[^/]+\/?$/i.test(url.pathname);
  const variants = isProductRoute ? url.searchParams.getAll('variant') : [];
  const skus = isProductRoute ? url.searchParams.getAll('sku') : [];
  if (variants.length > 1 || skus.length > 1 || (variants.length && skus.length)) return null;
  const validShopifyVariant = (v) => /^[1-9]\d{5,19}$/.test(v);
  const validShoplazzaUuid = (v) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
  const validShoplineSku = (v) => /^[1-9]\d{20,31}$/.test(v);
  if (variants.length && !validShopifyVariant(variants[0]) && !validShoplazzaUuid(variants[0])) return null;
  // Legacy short numeric SKU hints identify no native variant. Preserve
  // the stripped informational URL without promoting the hint to proof.
  const sku = skus[0];
  if (skus.length && !validShoplineSku(sku) && !/^[1-9]\d{0,19}$/.test(sku)) return null;
  const sourceVariantId = variants[0] || (validShoplineSku(sku) ? sku : null);
  url.search = listing.toString();
  url.hash = '';
  if (url.href.length > 2048) return null;
  return {
    merchant_domain: host, product_url: url.href,
    ...(sourceVariantId ? { source_variant_id: sourceVariantId } : {}),
  };
}

function linkOf({ title, merchant_domain, product_url }) {
  if (typeof title !== 'string' || !title.trim()) return null;
  const link = productLink(merchant_domain, product_url);
  return link && { title: title.trim().slice(0, 300), ...link };
}

function storedSource({ name, sql, queryWithBudget, env, scope = () => [] }) {
  const timeoutMs = 400;
  // Only a plain query and market. A source that cannot honor filters, a
  // merchant scope or pagination must never supplement that narrower search.
  const enabled = (args = {}) => env[`RECALL_SOURCE_${name.toUpperCase()}`] === 'on' && !isSandbox(env)
    && Object.keys(args).every((key) => key === 'query' || key === 'market');
  // Project only a validated link. Internal callers can retain approved
  // fields from the same row without joining on a potentially duplicate URL.
  async function searchMapped({ query, market, signal }, project = link => link) {
    if (!enabled() || signal?.aborted || typeof query !== 'string' || !query.trim()
        || query.trim().length > resolveSearchQueryMaxChars(env)
        || typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) return [];
    const currency = resolveServingCurrency(market);
    const extra = scope();
    if (!currency || !extra) return [];
    // Bind a literal substring, including %, _ and backslash. The database
    // budget bounds pool checkout and the query even if the caller moves on.
    const pattern = '%' + query.trim().replace(/[\\%_]/g, '\\$&') + '%';
    const { rows } = await queryWithBudget(sql, [pattern, market, currency, query.trim(), ...extra], { timeoutMs });
    return signal?.aborted ? [] : rows.map(row => {
      const link = linkOf(row);
      return link && project(link, row);
    }).filter(Boolean);
  }
  return {
    name, kind: 'stored', timeoutMs, enabled,
    search: args => searchMapped(args),
    searchMapped,
  };
}

module.exports = { storedSource, productLink };
