'use strict';

const { isIP } = require('node:net');
const { isSandbox } = require('../config/platform');
const { resolveSearchQueryMaxChars } = require('../findProductsMulti/queryLengthLimit');
const { resolveServingCurrency } = require('./buyerMarket');
const { parsePublicHttpUrl } = require('./publicUrlFetch');

// A stored source contributes only an identified merchant's product page. Never
// return raw SQL rows, feed payloads, tracking hosts, prices or purchasable ids.
function linkOf(row) {
  const { title, merchant_domain: domain, product_url: page } = row;
  if (typeof title !== 'string' || !title.trim() || typeof domain !== 'string'
      || typeof page !== 'string' || page.length > 2048 || /[\\\s\x00-\x1f\x7f]/.test(page)) return null;
  let url;
  try { url = parsePublicHttpUrl(page); } catch { return null; }
  const host = url.hostname.replace(/^www\./, '');
  if (url.protocol !== 'https:' || url.port || url.href.length > 2048 || isIP(host) || !host.includes('.') || url.pathname === '/'
      || host !== domain.toLowerCase().replace(/^www\./, '')) return null;
  return { title: title.trim().slice(0, 300), merchant_domain: host, product_url: url.href };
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
