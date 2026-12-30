'use strict';

// A private read for Pivota Shopping Agent. No caller-supplied destination, merchant fetch,
// cart, session, database of results or call into the partner MCP tools.
const { timingSafeEqual } = require('node:crypto');
const express = require('express');
const { isSandbox } = require('../config/sandbox');
const { scrubQuery, hasProductWords, hasSensitiveCatalogText } = require('./catalogSearchQuery');
const { isPrivateRetailText } = require('./retailInputPrivacy');
const {
  createShopifyCatalogSharedBudget,
  sharedBudgetEnabled,
  parseRetryAfterMs,
} = require('./shopifyCatalogSharedBudget');

const PATH = '/shopping-agent/discovery/shopify';
const BUDGET_MS = 2000;
const MAX_RESULTS = 20;
const enabled = (env) => env.SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED === '1';

function authorized(req, secret) {
  if (typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{32,128}$/.test(secret)) return false;
  const given = Buffer.from(req.get('authorization') || '');
  const expected = Buffer.from('Bearer ' + secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Keep the size grammar in step with Shopping Agent's model.ts. The value is
// only a local ordering hint. It is never appended to the external query.
const SIZE = /^(?:(?:size\s+)?\d+(?:\.\d+)?\s*(?:fl(?:uid)?\.?\s*oz|oz|ml|milliliters?|liters?|kg|g|grams?|(?:fluid\s+)?ounces?)|(?:US\s+|UK\s+|EU\s+)?size\s+(?:(?:US|UK|EU)\s+)?(?:\d{1,3}(?:\.\d+)?|XX?S|S|M|L|X{1,3}L|small|medium|large))$/i;

// Reject a sensitive or ambiguous request as a whole. Never turn a URL, phone number
// or an address into a broader shopping query by deleting just the sensitive tokens.
function searchText(body) {
  if (!body || body.market !== 'US' || typeof body.query !== 'string' || body.query.length > 160 ||
      Object.keys(body).some(k => !['market', 'query', 'requested_size'].includes(k))) return null;
  const size = body.requested_size;
  if (size !== undefined && (typeof size !== 'string' || size.length > 64 || /[\p{C}]/u.test(size) || !SIZE.test(size))) return null;
  if (isPrivateRetailText(body.query)) return null;
  const normalized = body.query.normalize('NFKC');
  if (normalized.length > 160 || /[\p{C}@:/\\#?=<>]|%[0-9a-f]{2}/iu.test(normalized)) return null;
  const { text, redactions } = scrubQuery(normalized);
  if (redactions || !hasProductWords(text) || !/\p{L}/u.test(text)) return null;
  if (hasSensitiveCatalogText(text)) return null;
  return text;
}

function label(value, limit = 200) {
  if (typeof value !== 'string' || value.length > limit || /[\p{C}<>]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

function productRow(product, variant) {
  // safeVariant in the host catalog client has already required an HTTPS PDP, host
  // syntax, variant GID and (if present) the tracked GID's two attribution fields.
  const title = label(product.title);
  if (!title || product.id.startsWith('gid://shopify/ProductVariant/') || !variant.url || variant.url.length > 2048 || /[\\\s#]/u.test(variant.url)) return null;
  const url = new URL(variant.url);
  const domain = url.hostname.replace(/^www\./, '');
  const sellerOrigin = variant.seller.url && new URL(variant.seller.url).hostname.replace(/^www\./, '');
  if (!domain.includes('.') || (domain !== variant.seller.domain && domain !== sellerOrigin)) return null;
  if (/\.(?:local|internal|localhost|invalid|test|onion)$/.test(domain)) return null;
  if (!/^https:\/\/[a-z0-9.-]+\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/[a-z0-9_.-]+\/?(?:\?|$)/i.test(variant.url)) return null;
  const nativeId = variant.id.split('/').pop();
  const tracked = new URLSearchParams(variant.source_id.split('?')[1]);
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (!/^(?:variant|_gsid|shcgid|shclid|utm_[a-z_]+)$/.test(key) || seen.has(key) ||
        !/^[a-zA-Z0-9._~-]{1,256}$/.test(value)) return null;
    if (key === 'variant' && value !== nativeId) return null;
    if (tracked.has(key) && tracked.get(key) !== value) return null;
    seen.add(key);
  }
  if (variant.options.length > 8) return null;
  const options = variant.options.map(o => ({ name: label(o.name, 64), label: label(o.label, 128) }));
  if (options.some(o => !o.name || !o.label)) return null;
  return {
    source: 'shopify_global_catalog',
    product_id: product.id,
    variant_id: variant.id,
    source_variant_id: variant.source_id,
    title,
    brand: label(product.brand),
    variant_title: label(variant.title),
    options,
    seller_domain: domain,
    seller_name: label(variant.seller.name),
    product_url: variant.url,
    price: variant.price && variant.price.amount / 100,
    currency: 'USD',
    in_stock: variant.availability?.available,
  };
}

const MEASUREMENT = /\b(\d+(?:\.\d+)?)\s*(fl(?:uid)?\.?\s*(?:oz|ounces?)|oz|ml|milliliters?|liters?|l|kg|g|grams?|ounces?)\b/gi;
function measurements(value) {
  return Array.from(value.matchAll(MEASUREMENT), ([, quantity, raw]) => ({
    count: Number(quantity),
    unit: raw.toLowerCase().replace(/[.\s]/g, '').replace(/milliliters?/, 'ml')
      .replace(/liters?/, 'l').replace(/grams?/, 'g').replace(/ounces?/, 'oz').replace('fluid', 'fl'),
  }));
}

function prioritizeSize(rows, requestedSize) {
  if (!requestedSize) return rows;
  const [wanted] = measurements(requestedSize);
  // Mirror Shopping Agent's US default. Preserve explicit UK/EU systems.
  const simpleSize = s => s.toLowerCase().replace(/\bsize\s+/, '').trim().replace(/^us\s*/, '');
  const available = [], unknown = [], unavailable = [], others = [];
  for (const row of rows) {
    const evidence = row.options.find(o => /^(?:size|weight|volume|shoe size|clothing size)$/i.test(o.name))?.label || row.variant_title || '';
    const seen = wanted && measurements(evidence).filter(m => m.unit === wanted.unit);
    const matchesSize = wanted
      ? seen.length > 0 && seen.every(m => m.count === wanted.count)
      : simpleSize(requestedSize) === simpleSize(evidence);
    if (!matchesSize) others.push(row);
    else if (row.in_stock === true) available.push(row);
    else if (row.in_stock === false) unavailable.push(row);
    else unknown.push(row);
  }
  return [...available, ...unknown, ...unavailable, ...others];
}

function rowsOf(products, requestedSize) {
  // Preserve a requested size before interleaving products and enforcing the
  // response limits. A T-shirt with many colors cannot fill the entire page.
  const groups = products.slice(0, 10).map(p =>
    prioritizeSize(p.variants.map(v => productRow(p, v)).filter(Boolean), requestedSize));
  const rows = [];
  let bytesLeft = 120 * 1024; // The UI accepts up to 128 KiB, including the response envelope.
  const seen = new Set();
  for (let i = 0; groups.some(g => g.length > i); i++) {
    for (const group of groups) {
      const variant = group[i];
      if (!variant || seen.has(variant.variant_id)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(variant)) + 1;
      if (bytes > bytesLeft) continue;
      bytesLeft -= bytes;
      seen.add(variant.variant_id);
      rows.push(variant);
      if (rows.length === MAX_RESULTS) return rows;
    }
  }
  return rows;
}

// The gateway's existing fleet-wide atomic counter. Only a fixed key, count and
// expiration are persisted. No per-user or per-query identifiers, no local fallback.
function createBudget(getDb) {
  let store, nextCheck = 0;
  return async function reserve() {
    if (Date.now() < nextCheck) return false;
    nextCheck = Date.now() + 200; // Shed bursts locally before touching Postgres.
    if (!store) {
      const db = getDb();
      if (!db) throw Error('quota_unavailable');
      const { PostgresKvStore } = await import('../../safety-kernel/src/stores/postgresKvStore.js');
      store = new PostgresKvStore({ db, namespace: 'shopping_agent_discovery' });
    }
    if (await store.incrementCounterBelow('shopify', 1, { ttlMs: 1000 }) !== 1) return false;
    nextCheck = Date.now() + 1000;
    return true;
  };
}

async function createClient(env, fetchImpl, upstreamState) {
  const { createHostShopifyCatalogClient } = await import('../../mcp-server/src/hostShopifyCatalogClient.js');
  const { attributionFetch } = await import('../../mcp-server/src/shopifyCatalogAttribution.js');
  const transport = fetchImpl || attributionFetch(env);
  return createHostShopifyCatalogClient({
    env,
    profileUrl: env.UCP_AGENT_PROFILE_URL || env.SHOPIFY_CATALOG_DRAFT_PROFILE_URL || 'https://ucp.pivota.cc/.well-known/ucp-agent',
    fetchImpl: async (url, init) => {
      init.signal.throwIfAborted();
      const response = await transport(url, { ...init, timeoutMs: BUDGET_MS });
      if (upstreamState) upstreamState.lastStatus = response.status;
      if (response.status !== 200) {
        if (upstreamState && response.status === 429) {
          upstreamState.retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
        }
        await response.body?.cancel();
        return response;
      }
      // Bound both direct and relayed responses, including compressed/chunked ones.
      const parts = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > 1024 * 1024) throw Error('response_limit');
        parts.push(part);
      }
      return { status: 200, json: async () => JSON.parse(Buffer.concat(parts).toString('utf8')) };
    },
  });
}

function mountShoppingAgentDiscovery(app, {
  env = process.env,
  blockedHost,
  queryWithheld,
  fetchImpl,
  getDb,
  sharedBudget: injectedSharedBudget,
  reserve,
  budgetMs = BUDGET_MS,
} = {}) {
  const parse = express.json({ limit: 1024, inflate: false });
  const sharedBudget = sharedBudgetEnabled(env)
    ? (injectedSharedBudget || createShopifyCatalogSharedBudget({ env, getDb }))
    : null;
  const reserveFn = reserve || (sharedBudget ? () => sharedBudget.reserve() : createBudget(getDb));
  const upstreamState = { retryAfterMs: undefined, lastStatus: undefined };
  let client, busy = false;

  app.post(PATH, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!enabled(env) || isSandbox(env) || blockedHost(req) || queryWithheld()) return res.sendStatus(404);
    if (req.get('origin') || !authorized(req, env.SHOPPING_AGENT_DISCOVERY_SECRET)) return res.sendStatus(401);
    if (!req.is('application/json') || req.url.includes('?')) return res.sendStatus(400);
    parse(req, res, err => err ? res.sendStatus(err.status === 413 ? 413 : 400) : next());
  }, async (req, res) => {
    const query = searchText(req.body);
    if (!query) return res.sendStatus(400);
    // Never silently fall back to the keyless Shopify tier.
    if (!env.SHOPIFY_CATALOG_CLIENT_ID?.trim() || !env.SHOPIFY_CATALOG_CLIENT_SECRET?.trim()) return res.sendStatus(503);
    if (busy) return res.sendStatus(429);
    busy = true;
    const mayUseSharedRoute = () => sharedBudgetEnabled(env) && enabled(env) && !isSandbox(env)
      && !blockedHost(req) && !queryWithheld() && authorized(req, env.SHOPPING_AGENT_DISCOVERY_SECRET);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    res.once('close', cancel);
    let timedOut = false;
    let reserved = false;
    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, budgetMs);
    try {
      const search = async () => {
        if (!await reserveFn()) return null;
        reserved = true;
        if (sharedBudget) {
          upstreamState.retryAfterMs = undefined;
          upstreamState.lastStatus = undefined;
        }
        client ||= await createClient(env, fetchImpl, sharedBudget ? upstreamState : undefined);
        abort.signal.throwIfAborted();
        // A concurrent catalog call can open the breaker while our reservation
        // or client initialization is in flight. Never retry on another budget.
        if (sharedBudget && (sharedBudget.isOpen() || !mayUseSharedRoute())) return null;
        return client.search({ query, market: 'US', currency: 'USD', limit: 10, signal: abort.signal, includeBrand: true });
      };
      const products = await Promise.race([
        search(),
        new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })),
      ]);
      if (!products || (sharedBudget && !mayUseSharedRoute())) return res.sendStatus(429);
      const rows = rowsOf(products, req.body.requested_size);
      if (sharedBudget && !sharedBudget.isOpen()) sharedBudget.recordSuccess();
      return res.json({ market: 'US', products: rows });
    } catch (err) {
      if (sharedBudget && reserved) {
        if (err?.code === 'SHOPIFY_CATALOG_RATE_LIMITED') {
          sharedBudget.recordFailure({ status: 429, retryAfterMs: upstreamState.retryAfterMs });
        } else if (!res.destroyed || timedOut) {
          sharedBudget.recordFailure({ status: timedOut ? 504 : (upstreamState.lastStatus || 503) });
        }
      }
      if (res.destroyed) return;
      if (err?.code === 'SHOPIFY_CATALOG_RATE_LIMITED') return res.sendStatus(429);
      return res.sendStatus(abort.signal.aborted ? 504 : 503);
    } finally {
      clearTimeout(timer);
      res.off('close', cancel);
      busy = false;
    }
  });
}

module.exports = { enabled, mountShoppingAgentDiscovery, createBudget, PATH };
