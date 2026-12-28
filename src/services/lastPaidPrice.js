'use strict';

/**
 * Step 2 of `last_paid_price_plan_2026_12_25.md`:
 * When a search row shows NO price (the store gave none in this request, and any stale stored price
 * was withheld), attach `last_known_price` from a completed (paid) AgenPaz checkout recorded in
 * `public.agenpaz_order_outcomes` within the last 30 days.
 *
 * INVARIANTS (Peng, 2026-12-25):
 *   1. Switch `LAST_PAID_PRICE_ENABLED` (default off; disabled in partner sandbox).
 *   2. Exact match only: same store (`store_host` or `shop_domain`, `www.` folded), same page
 *      (`product_path`), same option number (`variant_id`), same market (`market_country`), and
 *      same currency (`currency`), from a `completed` (paid) non-skipped order <= 30 days old.
 *   3. Own field `last_known_price`: `{ amount, currency, day, note }` using `unit_minor` (item
 *      price before any personal discount), UTC ISO day `YYYY-MM-DD` only (never a timestamp, never
 *      the word "bought"), and **NEVER** written into `price`.
 *   4. Multi-option products: placed ONLY on the matching option in `variants[]`, never on the parent
 *      card. Single-option products: placed on `row.last_known_price` (and `variants[0]` if present).
 *   5. `/ucp/mcp` knows only a current price (`shapeUcpProduct` drops unpriced / `live_quote_required`
 *      rows), so unpriced rows stay omitted on `/ucp/mcp` as today.
 *   6. Never used to filter ("under $30"), sort, pick a seller, or buy; never written to catalog tables.
 *      This module is the ONLY non-test gateway file allowed to name `agenpaz_order_outcomes`, and no
 *      purchase/checkout module may import it.
 *   7. One bounded read per page, at most 100 ms; on any timeout/missing-table/DB failure, the page
 *      is served unchanged.
 */

const crypto = require('node:crypto');
const sandbox = require('../config/sandbox');
const { resolveServingCurrency } = require('./buyerMarket');
const { isLegacySeedProjectedOp } = require('./legacySeedIdServability');
const { marketIsUnnamed, resolveRequestMarket } = require('./requestMarket');
const { readCanonicalSearchPricePair } = require('./searchProductPrice');

const FLAG = 'LAST_PAID_PRICE_ENABLED';
const TABLE = 'public.agenpaz_order_outcomes';
const MAX_AGE_DAYS = 30;
const MAX_AGE_MS = MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
const LOOKUP_BUDGET_MS = 100;
const NOTE_TEXT = 'last known price; check the price at the store';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

const STORE_URL_FIELDS = Object.freeze([
  'merchant_canonical_url',
  'destination_url',
  'external_url',
  'canonical_url',
  'url',
]);

const SELECT_LAST_PAID_SQL = `
  SELECT store_host,
         shop_domain,
         product_path,
         variant_id,
         item_ref,
         outcome,
         skip_reason,
         market_country,
         currency,
         unit_minor,
         ended_at,
         purchase_id
    FROM ${TABLE}
   WHERE outcome = 'completed'
     AND skip_reason IS NULL
     AND market_country = $1
     AND currency = $2
     AND ended_at >= to_timestamp($3)
     AND item_ref = ANY($4::text[])
   ORDER BY ended_at DESC, purchase_id DESC
`;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLastPaidPriceEnabled(env = process.env) {
  if (sandbox.copiedPricesAreFresh(env)) return false;
  return /^(1|true|yes|on)$/i.test(String(env?.[FLAG] ?? '').trim());
}

function foldHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
  return host.startsWith('www.') ? host.slice(4) : host;
}

function isOwnOrNonStoreHost(host) {
  if (!host || !host.includes('.')) return true;
  if (host === 'pivota.cc' || host.endsWith('.pivota.cc')) return true;
  if (host === 'agenpaz.com' || host.endsWith('.agenpaz.com')) return true;
  if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  return false;
}

function normalizeProductPath(rawPath) {
  let path = String(rawPath || '').trim();
  if (!path) return '';
  if (!path.startsWith('/')) {
    path = `/products/${path}`;
  }
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || '/';
}

function computeItemRef(host, path, variantId) {
  const h = foldHost(host);
  const p = normalizeProductPath(path);
  const v = String(variantId || '').trim();
  if (!h || !p || !v) return null;
  return crypto.createHash('sha256').update(`${h}|${p}|${v}`, 'utf8').digest('hex').slice(0, 16);
}

function extractStorePageFromRow(row) {
  if (!isPlainObject(row)) return null;
  const candidates = [];
  for (const field of STORE_URL_FIELDS) {
    if (typeof row[field] === 'string' && row[field].trim()) candidates.push(row[field].trim());
  }
  const snapUrl = row.seed_data?.snapshot?.canonical_url;
  if (typeof snapUrl === 'string' && snapUrl.trim()) candidates.push(snapUrl.trim());

  for (const rawUrl of candidates) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    const host = foldHost(parsed.hostname);
    if (isOwnOrNonStoreHost(host)) continue;
    const path = normalizeProductPath(parsed.pathname);
    if (!path || path === '/') continue;
    return { host, path };
  }
  return null;
}

function hasPositiveAmount(node, fallbackCurrency = 'USD') {
  if (!isPlainObject(node)) return false;
  if (readCanonicalSearchPricePair(node, fallbackCurrency)) return true;
  for (const key of ['price', 'price_amount', 'priceAmount', 'current_price', 'currentPrice', 'sale_price', 'salePrice', 'offer_price', 'offerPrice', 'min_price', 'minPrice']) {
    const val = node[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return true;
    if (typeof val === 'string' && val.trim() !== '') {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) return true;
    }
    if (isPlainObject(val)) {
      for (const sub of ['amount', 'value', 'current', 'sale', 'min']) {
        const n = Number(val[sub]);
        if (Number.isFinite(n) && n > 0) return true;
      }
    }
  }
  return false;
}

function isRowCompletelyUnpriced(row, currency = 'USD') {
  if (!isPlainObject(row)) return false;
  if (hasPositiveAmount(row, currency)) return false;
  if (Array.isArray(row.offers) && row.offers.some((o) => hasPositiveAmount(o, currency))) return false;
  return true;
}

function normalizeOptionId(rawId, parentIds) {
  const id = String(rawId ?? '').trim();
  if (!id || id.length > 20) return null;
  if (/^(default|default[_\s-]?title|canonical|null|undefined)$/i.test(id)) return null;
  if (parentIds.has(id)) return null;
  return id;
}

function parentIdsOf(row) {
  const ids = new Set();
  for (const key of ['product_id', 'id', 'external_product_id', 'pivota_signature_id', 'product_key']) {
    const v = String(row?.[key] ?? '').trim();
    if (v) ids.add(v);
  }
  return ids;
}

function extractPageCandidates(products, currency) {
  const items = [];
  const itemRefs = new Set();
  if (!Array.isArray(products)) return { items, itemRefs: [] };

  for (let rowIndex = 0; rowIndex < products.length; rowIndex += 1) {
    const row = products[rowIndex];
    if (!isRowCompletelyUnpriced(row, currency)) continue;
    const storePage = extractStorePageFromRow(row);
    if (!storePage) continue;
    const parentIds = parentIdsOf(row);
    const variants = Array.isArray(row.variants) ? row.variants : null;

    if (variants && variants.length > 1) {
      for (let variantIndex = 0; variantIndex < variants.length; variantIndex += 1) {
        const v = variants[variantIndex];
        if (!isPlainObject(v) || hasPositiveAmount(v, currency)) continue;
        const variantId = normalizeOptionId(
          v.shopify_variant_id ?? v.variant_id ?? v.id ?? v.variant_attributes?.variant_id,
          parentIds,
        );
        if (!variantId) continue;
        const itemRef = computeItemRef(storePage.host, storePage.path, variantId);
        if (!itemRef) continue;
        itemRefs.add(itemRef);
        items.push({
          rowIndex,
          variantIndex,
          singleOption: false,
          host: storePage.host,
          path: storePage.path,
          variantId,
          itemRef,
        });
      }
    } else if (variants && variants.length === 1) {
      const v = variants[0];
      if (!isPlainObject(v) || hasPositiveAmount(v, currency)) continue;
      const variantId = normalizeOptionId(
        v.shopify_variant_id ?? v.variant_id ?? v.id ?? row.shopify_variant_id ?? row.variant_id ?? row.default_variant_id,
        parentIds,
      );
      if (!variantId) continue;
      const itemRef = computeItemRef(storePage.host, storePage.path, variantId);
      if (!itemRef) continue;
      itemRefs.add(itemRef);
      items.push({
        rowIndex,
        variantIndex: 0,
        singleOption: true,
        host: storePage.host,
        path: storePage.path,
        variantId,
        itemRef,
      });
    } else {
      const variantId = normalizeOptionId(
        row.shopify_variant_id ?? row.variant_id ?? row.default_variant_id,
        parentIds,
      );
      if (!variantId) continue;
      const itemRef = computeItemRef(storePage.host, storePage.path, variantId);
      if (!itemRef) continue;
      itemRefs.add(itemRef);
      items.push({
        rowIndex,
        variantIndex: -1,
        singleOption: true,
        host: storePage.host,
        path: storePage.path,
        variantId,
        itemRef,
      });
    }
  }

  return { items, itemRefs: [...itemRefs] };
}

function resolvePageMarketAndCurrency(body, req) {
  const payload = isPlainObject(req?.body?.payload) ? req.body.payload : {};
  const search = isPlainObject(payload.search) ? payload.search : payload;
  const rawMarket = !marketIsUnnamed(search.market)
    ? search.market
    : !marketIsUnnamed(req?.body?.metadata?.market)
      ? req.body.metadata.market
      : !marketIsUnnamed(body?.market)
        ? body.market
        : body?.market_assumed?.code;
  const { market } = resolveRequestMarket(rawMarket);
  const normalizedMarket = String(market || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalizedMarket)) return null;
  const currency = resolveServingCurrency(normalizedMarket);
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return null;
  return { market: normalizedMarket, currency };
}

function minorToMajor(unitMinor, currency) {
  const ccy = String(currency || '').toUpperCase();
  const decimals = ZERO_DECIMAL_CURRENCIES.has(ccy) ? 0 : THREE_DECIMAL_CURRENCIES.has(ccy) ? 3 : 2;
  if (decimals === 0) return unitMinor;
  const factor = 10 ** decimals;
  return Number((unitMinor / factor).toFixed(decimals));
}

function parseEndedAtMs(rawEndedAt) {
  if (rawEndedAt instanceof Date) {
    const ms = rawEndedAt.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof rawEndedAt === 'number' && Number.isFinite(rawEndedAt)) {
    return rawEndedAt > 1e11 ? rawEndedAt : rawEndedAt * 1000;
  }
  if (typeof rawEndedAt === 'string' && rawEndedAt.trim()) {
    const ms = Date.parse(rawEndedAt);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function formatLastKnownPrice(unitMinor, currency, endedAtMs) {
  return {
    amount: minorToMajor(unitMinor, currency),
    currency,
    day: new Date(endedAtMs).toISOString().slice(0, 10),
    note: NOTE_TEXT,
  };
}

function selectNewestMatchingOutcome(dbRows, candidate, { market, currency, cutoffMs, nowMs }) {
  let best = null;
  for (const row of dbRows) {
    if (!isPlainObject(row)) continue;
    if (row.outcome !== undefined && String(row.outcome) !== 'completed') continue;
    if (row.skip_reason !== undefined && row.skip_reason !== null) continue;
    if (String(row.market_country || '').trim().toUpperCase() !== market) continue;
    if (String(row.currency || '').trim().toUpperCase() !== currency) continue;
    if (String(row.variant_id || '').trim() !== candidate.variantId) continue;

    const storeMatch =
      foldHost(row.store_host) === candidate.host || foldHost(row.shop_domain) === candidate.host;
    if (!storeMatch) continue;

    if (normalizeProductPath(row.product_path) !== candidate.path) continue;

    const unitMinor = Number(row.unit_minor);
    if (!Number.isSafeInteger(unitMinor) || unitMinor <= 0) continue;

    const endedAtMs = parseEndedAtMs(row.ended_at);
    if (endedAtMs === null || endedAtMs < cutoffMs || endedAtMs > nowMs + 60_000) continue;

    if (
      !best ||
      endedAtMs > best.endedAtMs ||
      (endedAtMs === best.endedAtMs && String(row.purchase_id || '') > best.purchaseId)
    ) {
      best = {
        unitMinor,
        endedAtMs,
        purchaseId: String(row.purchase_id || ''),
      };
    }
  }
  return best;
}

function withWallClockBudget(promise, budgetMs) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('last_paid_price_budget_exceeded');
      err.code = 'LAST_PAID_PRICE_TIMEOUT';
      reject(err);
    }, budgetMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function shouldInspectInvokeSearchBody(body, ctx, env = process.env) {
  if (!isLastPaidPriceEnabled(env)) return false;
  if (!isLegacySeedProjectedOp(ctx?.operation)) return false;
  if (!isPlainObject(body) || !Array.isArray(body.products) || body.products.length === 0) return false;
  return true;
}

async function attachLastPaidPricesToSearchBody(
  body,
  { req = null, queryFn = null, env = process.env, now = Date.now, budgetMs = LOOKUP_BUDGET_MS } = {},
) {
  if (!isLastPaidPriceEnabled(env)) return body;
  if (!isPlainObject(body) || !Array.isArray(body.products) || body.products.length === 0) return body;
  if (typeof queryFn !== 'function') return body;

  const scope = resolvePageMarketAndCurrency(body, req);
  if (!scope) return body;

  const { items, itemRefs } = extractPageCandidates(body.products, scope.currency);
  if (items.length === 0 || itemRefs.length === 0) return body;

  const nowMs = now();
  const cutoffMs = nowMs - MAX_AGE_MS;
  const clampedBudgetMs = Math.min(LOOKUP_BUDGET_MS, Math.max(1, Number(budgetMs) || LOOKUP_BUDGET_MS));

  let dbRows = null;
  try {
    const res = await withWallClockBudget(
      queryFn(SELECT_LAST_PAID_SQL, [scope.market, scope.currency, cutoffMs / 1000, itemRefs], clampedBudgetMs),
      clampedBudgetMs,
    );
    dbRows = Array.isArray(res?.rows) ? res.rows : [];
  } catch {
    // Missing table, slow statement, or pool error -> page goes out unchanged as today.
    return body;
  }

  if (dbRows.length === 0) return body;

  let mutated = false;
  const nextProducts = body.products.slice();

  for (const candidate of items) {
    const match = selectNewestMatchingOutcome(dbRows, candidate, {
      market: scope.market,
      currency: scope.currency,
      cutoffMs,
      nowMs,
    });
    if (!match) continue;

    const hint = formatLastKnownPrice(match.unitMinor, scope.currency, match.endedAtMs);
    const currentRow = nextProducts[candidate.rowIndex];
    let updatedRow = currentRow;

    if (candidate.variantIndex >= 0 && Array.isArray(currentRow.variants)) {
      const nextVariants = currentRow.variants.slice();
      nextVariants[candidate.variantIndex] = {
        ...nextVariants[candidate.variantIndex],
        last_known_price: hint,
      };
      updatedRow = {
        ...currentRow,
        variants: nextVariants,
        ...(candidate.singleOption ? { last_known_price: hint } : {}),
      };
    } else if (candidate.singleOption) {
      updatedRow = {
        ...currentRow,
        last_known_price: hint,
      };
    }

    if (updatedRow !== currentRow) {
      nextProducts[candidate.rowIndex] = updatedRow;
      mutated = true;
    }
  }

  if (!mutated) return body;
  return {
    ...body,
    products: nextProducts,
    ...(Array.isArray(body.results) && body.results === body.products ? { results: nextProducts } : {}),
  };
}

module.exports = {
  FLAG,
  TABLE,
  MAX_AGE_DAYS,
  LOOKUP_BUDGET_MS,
  NOTE_TEXT,
  SELECT_LAST_PAID_SQL,
  isLastPaidPriceEnabled,
  foldHost,
  normalizeProductPath,
  computeItemRef,
  extractPageCandidates,
  shouldInspectInvokeSearchBody,
  attachLastPaidPricesToSearchBody,
};
