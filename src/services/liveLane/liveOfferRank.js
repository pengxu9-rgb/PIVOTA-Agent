'use strict';

/**
 * THE LIVE LANE'S RANK RULE (recall test Phase B, owner 2026-12-09). A PURE function: no I/O, no clock, no settings.
 * Nothing calls it yet; the shadow lane applies it next, and the recall job then counts first_correct / first_cheapest.
 *
 * The owner's decision, quoted: "i prefer any correct seller, because most users care about price if the product is
 * authentic." Price ranks first, but only among offers we have PROVEN are the product (the review, 12-09: on today's
 * path the cheapest "likely" pair is most often a mini, a refill, a wrong size or a grey-market listing). So:
 *
 *   OUT      not offered: verdict not confirmed/likely, not in stock (unknown counts as not), not the market's currency,
 *            no usable price, a seller the admission STOPS (excluded / held / withdrawn), or a seller the admission
 *            read and would NOT show (admission_show === false; owner 2026-12-09 "Drop it"). Unread stays in.
 *   tier 1   settled: the backend's rules settled the pair (judge reason rules:gtin or rules:text) and the admission
 *            would show the seller. A low price does NOT demote it: it keeps its tier and carries low_price: true
 *            (owner 2026-12-09 "Keep its tier, flag it": a real clearance price on the proven product can win).
 *   tier 2   model: every other offered candidate (the model's match only, or a seller the admission did not read),
 *            price not low.
 *   tier 3   outlier_low: a MODEL offer whose price is low.
 *   low      price < OUTLIER_RATIO x the reference price.
 *
 * Within a tier: price ascending, then confirmed before likely, then the lane's own order. A settled offer ranks
 * above every model offer whatever the prices. The price is the ITEM price in the market currency (owner 2026-12-09
 * "Item price for now"); landed price (shipping, tax) when the door reads carry them.
 *
 * The reference price (owner 2026-12-09 "Proven offers first"), first that applies:
 *   settled_median  the median of the settled offers' prices, when there are at least MIN_FOR_MEDIAN of them;
 *   reference       `referencePrice` (e.g. our stored anchor's price) when given in the market currency;
 *   all_median      the median of every offered price, when there are at least MIN_FOR_MEDIAN;
 *   none            nothing is low.
 * So cheap wrong-variant "likely" pairs cannot pull the reference down while proven offers can set it.
 *
 * Scope: the live lane's own offers only. Where integrated merchants' stored offers go is ADR-031 Am5 (last, after the
 * no-rail link), not this function's.
 *
 * Output: { order: [{ index, tier, low_price }], out: [{ index, reason }], counts }. Indexes into the input; codes only.
 */

const MATCHED = Object.freeze(['confirmed', 'likely']);
const SETTLED_REASONS = Object.freeze(['rules:gtin', 'rules:text']);
const ADMISSION_STOPS = Object.freeze(['excluded', 'held', 'withdrawn']);
const TIERS = Object.freeze(['settled', 'model', 'outlier_low']);
const OUTLIER_RATIO = 0.5;
const MIN_FOR_MEDIAN = 3;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const priceOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Why a candidate is not offered at all, or null. */
function outReason(c, currency) {
  if (!isObj(c)) return 'not_an_offer';
  if (!MATCHED.includes(c.verdict)) return 'not_matched';
  if (c.in_stock !== true) return c.in_stock === false ? 'not_in_stock' : 'stock_unknown';
  if (typeof currency !== 'string' || c.currency !== currency) return 'currency_wrong';
  if (priceOf(c.price) === null) return 'price_missing';
  if (ADMISSION_STOPS.includes(c.admission_reason)) return 'seller_stopped';
  if (c.admission_show === false) return 'seller_not_shown';
  return null;
}

function median(sorted) {
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** The reference price and where it came from. */
function referenceOf(settledPrices, allPrices, { referencePrice, referenceCurrency }, currency) {
  const sorted = (xs) => [...xs].sort((a, b) => a - b);
  if (settledPrices.length >= MIN_FOR_MEDIAN) return { price: median(sorted(settledPrices)), from: 'settled_median' };
  if (priceOf(referencePrice) !== null && referenceCurrency === currency) return { price: referencePrice, from: 'reference' };
  if (allPrices.length >= MIN_FOR_MEDIAN) return { price: median(sorted(allPrices)), from: 'all_median' };
  return { price: null, from: 'none' };
}

const settled = (c) => Array.isArray(c.reasons) && c.reasons.some((r) => SETTLED_REASONS.includes(r));

/**
 * candidates: [{ verdict, reasons, in_stock, currency, price, admission_show, admission_reason }]
 * PRICE UNIT: `price` is in MAJOR units of `currency` (24.5 = $24.50), a finite number > 0: the door's own
 *   listed.price (sellerDoorFacts.listedVariant -> merchantVariantSource.majorUnitsOf, which divides the store's
 *   minor-unit integer by the currency's exponent). Never minor units: every source is converted before it is ranked.
 * opts: { marketCurrency, referencePrice?, referenceCurrency? }
 */
function rankLiveOffers(candidates, opts = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const currency = opts.marketCurrency;
  const out = [];
  const offered = [];
  list.forEach((c, index) => {
    const reason = outReason(c, currency);
    if (reason) out.push({ index, reason });
    else offered.push({ index, c, price: c.price });
  });
  for (const o of offered) o.base = settled(o.c) && o.c.admission_show === true ? 'settled' : 'model';
  const ref = referenceOf(offered.filter((o) => o.base === 'settled').map((o) => o.price), offered.map((o) => o.price),
    opts, currency);
  for (const o of offered) {
    o.low = ref.price !== null && o.price < OUTLIER_RATIO * ref.price;
    o.tier = o.low && o.base === 'model' ? 'outlier_low' : o.base;
  }
  offered.sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier)
    || a.price - b.price
    || (a.c.verdict === 'confirmed' ? 0 : 1) - (b.c.verdict === 'confirmed' ? 0 : 1)
    || a.index - b.index);
  const counts = { candidates: list.length, offered: offered.length, outlier_reference: ref.from, tiers: {}, out: {} };
  for (const t of TIERS) counts.tiers[t] = offered.filter((o) => o.tier === t).length;
  for (const o of out) counts.out[o.reason] = (counts.out[o.reason] || 0) + 1;
  counts.settled_low_price = offered.filter((o) => o.tier === 'settled' && o.low).length;
  counts.first_tier = offered.length ? offered[0].tier : null;
  counts.first_low_price = offered.length ? offered[0].low : null;
  return { order: offered.map((o) => ({ index: o.index, tier: o.tier, low_price: o.low })), out, counts };
}

module.exports = { rankLiveOffers, OUTLIER_RATIO, MIN_FOR_MEDIAN, TIERS, SETTLED_REASONS, ADMISSION_STOPS };
