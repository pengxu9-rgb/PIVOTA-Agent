'use strict';

const { isIP } = require('node:net');
const { isSandbox } = require('../config/platform');
const { resolveSearchQueryMaxChars } = require('../findProductsMulti/queryLengthLimit');
const { resolveServingCurrency } = require('./buyerMarket');
const { parsePublicHttpUrl } = require('./publicUrlFetch');

// Match retailer_listing_identity in the backend's catalog_enrichment_agent/ingestion.py.
// Only these fields name a listing. A redirect, tracking parameter or fragment
// must never be copied into the public link.
const LISTING_QUERY_KEYS = new Map([['listing.example', ['prdtNo']]]);

function linkOf(row) {
  const { title, merchant_domain: domain, product_url: page } = row;
  if (typeof title !== 'string' || !title.trim() || typeof domain !== 'string'
      || typeof page !== 'string' || page.length > 2048 || /[\\\s\x00-\x1f\x7f]/.test(page)) return null;
  let url;
  try { url = parsePublicHttpUrl(page); } catch { return null; }
  const host = url.hostname.replace(/^www\./, '');
  if (url.protocol !== 'https:' || url.port || url.href.length > 2048 || isIP(host) || !host.includes('.')
      || !url.pathname.replace(/\/+$/, '') || /^#[!/]/.test(url.hash)
      || host !== domain.toLowerCase().replace(/^www\./, '')) return null;
  // Keep the escaped product path intact. Never decode a delimiter into a new route.
  const path = url.pathname
    .replace(/%3futm_[\s\S]*$/i, '')
    .replace(/;jsessionid=[^/;]*/gi, '')
    .replace(/\/ref=[^/]*(?=\/|$)/gi, '');
  if (!path.replace(/\/+$/, '') || path.startsWith('//')) return null;
  url.pathname = path;
  const listing = new URLSearchParams();
  for (const key of LISTING_QUERY_KEYS.get(host) || []) {
    const values = url.searchParams.getAll(key).map((v) => v.trim()).filter(Boolean);
    if (values.length !== 1 || /[\x00-\x1f\x7f]/.test(values[0])) return null;
    listing.set(key, values[0]);
  }
  // A storefront variant travels separately for dedupe and live reads. Never
  // infer it from the feed SKU or publish it as part of the listing link.
  if (url.searchParams.has('selling_plan')) return null;
  const variants = /\/products\/[^/]+\/?$/i.test(url.pathname) ? url.searchParams.getAll('variant') : [];
  if (variants.length > 1 || (variants.length && !/^[1-9]\d{5,19}$/.test(variants[0]))) return null;
  url.search = listing.toString();
  url.hash = '';
  if (url.href.length > 2048) return null;
  return {
    title: title.trim().slice(0, 300), merchant_domain: host, product_url: url.href,
    ...(variants.length ? { source_variant_id: variants[0] } : {}),
  };
}

function storedSource({ name, sql, queryWithBudget, env, scope = () => [] }) {
  const timeoutMs = 400;
  // Only a plain query and market. A source that cannot honor filters, a
  // merchant scope or pagination must never supplement that narrower search.
  const enabled = (args = {}) => env[`RECALL_SOURCE_${name.toUpperCase()}`] === 'on' && !isSandbox(env)
    && Object.keys(args).every((key) => key === 'query' || key === 'market');
  return {
    name, kind: 'stored', timeoutMs, enabled,
    async search({ query, market, signal }) {
      if (!enabled() || signal?.aborted || typeof query !== 'string' || !query.trim()
          || query.trim().length > resolveSearchQueryMaxChars(env)
          || typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) return [];
      const currency = resolveServingCurrency(market);
      const extra = scope();
      if (!currency || !extra) return [];
      // Bind a literal substring, including %, _ and backslash. The database
      // budget bounds pool checkout and the query even if the caller moves on.
      const pattern = '%' + query.trim().replace(/[\\%_]/g, '\\$&') + '%';
      const { rows } = await queryWithBudget(sql, [pattern, market, currency, ...extra], { timeoutMs });
      return signal?.aborted ? [] : rows.map(linkOf).filter(Boolean);
    },
  };
}

module.exports = { storedSource };
