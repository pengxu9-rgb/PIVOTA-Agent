'use strict';

// AN OLD STORED PRICE IS NOT SHOWN AS CURRENT (SEARCH_OLD_PRICE_WITHHOLD: off | shadow | on, read per call, default off).
//
// The first page of a beauty search asks the stores for its prices (services/liveMerchantSearchPrice.js). A product the
// store did not answer for keeps our stored price, however old that is. With `on`, once that read has ended, such a
// product loses its price and stock when the price was last read more than 7 days ago, or when no read is on record. It
// stays in the list in the form the backend gives an overdue listing (`commerce_verification: live_quote_required`), which
// every door already knows: /mcp and /public/mcp show it without a price, /ucp/mcp leaves it out and says so. `shadow`
// changes no answer. Both write one `search_old_price` line per page: a mode, a lane and counts.
//
// AFTER the read, never before: the search drops rows without a price while it ranks, and the read skips them.
//
// WHICH DATE. The beauty search hands on rows without any: it drops the seed data that dates a seed's price, and asks the
// catalog for an offer's read date only under CANONICAL_CATALOG_SERVED_PRICE_AS_OF, which also publishes it. So while this
// switch is `shadow` or `on` its two row builders keep the date beside the row under PRICE_READ_AT, a symbol, which no
// answer carries: catalog_offers.price_checked_at of the offer a catalog row is priced from, and
// seed_data.snapshot.extracted_at of a seed (the seed refresh's last price read). NOT the snapshot inside a catalog row:
// that is the copy made when the listing was imported, and no later price read updates it. A row without PRICE_READ_AT is
// dated by what it carries itself, as the list tiers do it (listPriceTiers.priceTierOf).
//
// `undated` is a row whose date was asked for and is not on record: it loses its price. `unasked` is a row nobody asked the
// date of: it keeps its price and is only counted. That is every row of the public beauty discovery bridge, whose lane
// carries no date, and the catalog rows of a database without that column. Taking them for old would empty whole pages of
// their prices for a reason that has nothing to do with the products.

const { priceTierOf } = require('./listPriceTiers');

const FLAG = 'SEARCH_OLD_PRICE_WITHHOLD';
// When the row's stored price was last read: an ISO string, or null when no read is on record.
const PRICE_READ_AT = Symbol.for('pivota.search.priceReadAt');
const ANSWERED = new Set(['merchant_live', 'merchant_cache']);

const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function oldPriceMode(env = process.env) {
  // PARTNER SANDBOX: copied catalog prices are fresh there (src/config/sandbox.js), so none is old.
  // eslint-disable-next-line global-require
  if (require('../config/sandbox').copiedPricesAreFresh(env)) return 'off';
  const value = String(env[FLAG] ?? '').trim().toLowerCase();
  return value === 'shadow' || value === 'on' ? value : 'off';
}

/** 'unpriced' | 'answered' | 'fresh' | 'old' | 'undated' | 'unasked': what stands behind the price of one row. Pure. */
function priceStanding(row, nowMs = Date.now()) {
  if (!isObj(row)) return 'unpriced';
  const readAt = row[PRICE_READ_AT];
  const tier = priceTierOf(readAt === undefined ? row : { price: row.price, price_as_of: readAt }, { nowMs });
  if (!tier.priced) return 'unpriced';
  if (ANSWERED.has(row.price_source)) return 'answered';
  if (tier.undated) return readAt === undefined ? 'unasked' : 'undated';
  return tier.stale ? 'old' : 'fresh';
}

// What states a price, a saving or stock, wherever a card carries it: on itself, its variants and offers, its seed (which the
// readers of a card's price also look into, searchProductPrice.js), its commerce facts and its market facts.
const PRICE_AND_STOCK = new Set([
  'price', 'price_amount', 'priceAmount', 'current_price', 'currentPrice', 'sale_price', 'salePrice', 'list_price', 'listPrice',
  'original_price', 'originalPrice', 'compare_at_price', 'compareAtPrice', 'offer_price', 'offerPrice', 'min_price', 'minPrice',
  'max_price', 'maxPrice', 'price_min', 'price_max', 'price_range', 'priceRange', 'pricing', 'regional_price',
  'currency', 'currency_code', 'price_currency', 'priceCurrency', 'price_as_of', 'price_checked_at', 'price_source', 'live_read',
  'in_stock', 'inStock', 'available', 'availability', 'availability_status', 'available_quantity', 'inventory_quantity', 'inventoryQuantity',
  'best_deal', 'all_deals', 'payment_offer_summary', 'payment_offer_evidence', 'payment_offer_badges', 'savings_presentation',
  'commerce_facts_v1', 'commerce_facts', 'agent_safe_commerce_facts',
]);
// Names that state a price or stock on a card and on the parts below, and something else anywhere deeper.
const ON_A_RECORD = new Set(['amount', 'value', 'current', 'sale', 'min', 'max', 'quantity']);
const RECORDS = new Set(['variants', 'offers', 'snapshot', 'seed_data', 'external_seed']);

function isPlain(value) {
  if (!isObj(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function withoutPriceAndStock(node, record = false) {
  if (Array.isArray(node)) return node.map((one) => withoutPriceAndStock(one, record));
  if (!isPlain(node)) return node;
  const next = { ...node }; // keeps the symbols the later steps of the search read
  for (const [key, value] of Object.entries(node)) {
    if (PRICE_AND_STOCK.has(key) || (record && ON_A_RECORD.has(key))) delete next[key];
    else if (key === 'offers' && Array.isArray(value)) next[key] = value.map(withheldOffer);
    else next[key] = withoutPriceAndStock(value, RECORDS.has(key));
  }
  return next;
}

// An offer as the backend writes an overdue one.
function withheldOffer(offer) {
  if (!isObj(offer)) return offer;
  return { ...withoutPriceAndStock(offer, true), price: null, availability: { in_stock: null, inventory_quantity: null }, freshness_ts: null };
}

/** A copy of the row without its price and stock, marked as the backend marks an overdue listing. Pure. */
function withheldRow(row) {
  const next = withoutPriceAndStock(row, true);
  delete next[PRICE_READ_AT];
  next.commerce_verification = {
    required: true, status: 'live_quote_required', reasons: ['stale_snapshot'], price_trusted: false, availability_trusted: false,
  };
  return next;
}

/**
 * The rows to serve and the counts of the page. `rows` is `products` itself unless the mode is `on`, a row lost its price
 * and nothing `skipped` the read. `page` is the part of the list the answer is cut to later; the counts are of that part.
 */
function withholdOldPrices(products, { mode, skipped = null, page = null, nowMs = Date.now() } = {}) {
  const standings = products.map((row) => priceStanding(row, nowMs));
  const loses = (standing) => !skipped && (standing === 'old' || standing === 'undated');
  const shown = page ? standings.slice(page.start, page.start + page.size) : standings;
  const count = (test) => shown.filter(test).length;
  const counts = { rows: shown.length };
  for (const name of ['answered', 'fresh', 'old', 'undated', 'unasked', 'unpriced']) counts[name] = count((standing) => standing === name);
  counts.lose_price = count(loses);
  const changes = mode === 'on' && standings.some(loses);
  return { rows: changes ? products.map((row, i) => (loses(standings[i]) ? withheldRow(row) : row)) : products, counts };
}

module.exports = { PRICE_READ_AT, oldPriceMode, priceStanding, withheldRow, withholdOldPrices };
