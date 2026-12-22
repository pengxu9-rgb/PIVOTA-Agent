'use strict';

// OVERDUE LISTINGS IN A SEARCH, PRICED BY THE STORE (SEARCH_OVERDUE_LIVE_READ, read per call, default off).
//
// The backend withholds the price and stock of a listing nobody has checked for 7 days. /mcp then shows it with no
// price and /ucp/mcp leaves it out. Asked (`include_live_lookup`), the backend sends the listing's store page and the
// number of every option (`live_lookup`; pivota-backend services/seed_live_lookup.py). This asks the store about them
// before the answer leaves. If every option is answered, the row is filled the way a fresh one is. If any is not, the
// row stays exactly as it was: a price for some of the options would let the stored list choose for the buyer. A stored
// price is never shown, and `live_lookup` never leaves the gateway (it is on no output allowlist).

const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const { productHandleFromUrl } = require('./ucpLiveOfferRead');

const MAX_ROWS = 10; // listings read for one search, among the first 20 (the overlay's own page)
const PAGE_ROWS = 20;
const LOOKUP_SIZE = 10; // options one merchant catalog lookup answers
const LOOKUPS_PER_STORE = 2;
// A warm store answers in about 0.8 s. The overlay's own page limit is 2.5 s.
const BUDGET_MS = 1500;

const overdueReadEnabled = (env = process.env) => String(env.SEARCH_OVERDUE_LIVE_READ || '').trim().toLowerCase() === 'on';

const isOverdue = (row) => row?.commerce_verification?.required === true;

/** The cards that ask the store about every option of one overdue row, or null when they cannot all be asked. */
function cardsOf(row, currency) {
  const { url, options, currency: listed } = row.live_lookup || {};
  if (!Array.isArray(options) || !options.length || options.length > LOOKUP_SIZE || listed !== currency) return null;
  const handle = productHandleFromUrl(url);
  const page = handle ? new URL(url) : null;
  if (!page || page.protocol !== 'https:') return null;
  const ids = options.map((o) => String(o?.lookup_variant_id ?? ''));
  if (new Set(ids).size !== ids.length || ids.some((id) => !/^[1-9]\d{5,19}$/.test(id))) return null;
  return ids.map((id) => ({ destination_url: `${page.origin}/products/${handle}`, source_variant_id: id, currency }));
}

/** What the store said about one option during this call, or null. Stock is null when it gave a price only. */
function answerTo(asked, card, started) {
  const amount = Number(card?.price);
  const at = Date.parse(card?.price_as_of);
  if (card?.destination_url !== asked.destination_url || card.source_variant_id !== asked.source_variant_id
      || card.price_source !== 'merchant_live' || card.currency !== asked.currency || !(amount > 0) || !(at >= started)) return null;
  const inStock = card.live_read?.variant_in_stock;
  return { id: asked.source_variant_id, amount, at, inStock: typeof inStock === 'boolean' ? inStock : null };
}

/** The row as a fresh one is served: each option with its own offer, and the first one in stock as its price. */
function filled(row, answers) {
  const { live_lookup: lookup, ...rest } = row;
  const { currency } = lookup;
  const template = row.offers?.[0] || {};
  // The backend names an offer by its option when the listing has no offer id of its own.
  const own = template.offer_id === `offer::${template.merchant_id}::${template.variant_id}`;
  const offerId = (a) => (own ? `offer::${template.merchant_id}::${a.id}` : template.offer_id);
  const inStock = answers.some((a) => a.inStock) || (answers.every((a) => a.inStock === false) ? false : null);
  const lead = answers.find((a) => a.inStock) || answers[0];
  return {
    ...rest,
    ...(row.offer_id === template.offer_id ? { offer_id: offerId(lead) } : {}),
    price: String(lead.amount),
    currency,
    ...(inStock === null ? {} : { in_stock: inStock }),
    price_source: 'merchant_live',
    price_as_of: new Date(Math.min(...answers.map((a) => a.at))).toISOString(),
    variants: answers.map(({ id }, i) => {
      const title = lookup.options[i].title;
      return { variant_id: id, id, ...(title ? { title, variant_attributes: { title } } : {}) };
    }),
    offers: answers.map((a) => ({
      ...template,
      offer_id: offerId(a), variant_id: a.id, price: String(a.amount), currency,
      availability: { in_stock: a.inStock, inventory_quantity: null }, freshness_ts: new Date(a.at).toISOString(),
    })),
    commerce_verification: {
      required: false, status: 'live_verified', reasons: [], price_trusted: true, availability_trusted: inStock !== null,
    },
  };
}

/**
 * @param {object[]} products the search's rows, in order
 * @param {{ market: string, inStockOnly?: boolean, read: (cards: object[], ms: number) => Promise<object[]>, now?: () => number }} deps
 *   `read` asks the stores and returns the same cards, in order, with what they answered. `inStockOnly`: the buyer
 *   asked for items in stock, so a row the store just said is sold out is left out.
 * @returns {Promise<{ products: object[], stats: object }>} never throws; a row it could not fill is the same object
 */
async function readOverdueRows(products, { market, inStockOnly = false, read, now = () => Date.now() }) {
  const currency = currencyForBuyerRegion(String(market || '').trim().toUpperCase());
  const stats = { overdue: 0, readable: 0, asked: 0, filled: 0, partly_answered: 0, unanswered: 0 };
  const stores = new Map(); // host -> its lookups, each a list of { row, cards }
  products.slice(0, PAGE_ROWS).forEach((row, index) => {
    if (!isOverdue(row)) return;
    stats.overdue += 1;
    const cards = currency ? cardsOf(row, currency) : null;
    if (!cards) return;
    stats.readable += 1;
    if (stats.asked >= MAX_ROWS) return;
    const host = new URL(cards[0].destination_url).hostname.replace(/^www\./, '');
    if (!stores.has(host)) stores.set(host, []);
    const lookups = stores.get(host);
    let lookup = lookups.find((entries) => entries.flatMap((e) => e.cards).length + cards.length <= LOOKUP_SIZE);
    if (!lookup) {
      if (lookups.length >= LOOKUPS_PER_STORE) return;
      lookups.push(lookup = []);
    }
    lookup.push({ index, cards });
    stats.asked += 1;
  });
  const out = [...products];
  const started = now();
  // One slow or failing store does not cost the others their price.
  await Promise.all([...stores.values()].flat().map(async (entries) => {
    const asked = entries.flatMap((e) => e.cards);
    let replies = [];
    try {
      replies = await read(asked.map((c) => ({ ...c })), BUDGET_MS);
    } catch { /* unanswered */ }
    let at = 0;
    for (const { index, cards } of entries) {
      const answers = cards.map((card, i) => answerTo(card, replies?.[at + i], started));
      at += cards.length;
      const got = answers.filter(Boolean).length;
      if (got === cards.length) out[index] = filled(products[index], answers);
      stats[got === cards.length ? 'filled' : got ? 'partly_answered' : 'unanswered'] += 1;
    }
  }));
  const served = inStockOnly ? out.filter((row, i) => row === products[i] || row.in_stock !== false) : out;
  return { products: served, stats: { ...stats, ms: now() - started } };
}

module.exports = { overdueReadEnabled, readOverdueRows, isOverdue, BUDGET_MS };
