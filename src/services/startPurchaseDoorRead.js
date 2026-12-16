'use strict';

/**
 * START_PURCHASE DOOR READ: one live read, at create time, of the ONE variant a buyer chose, at the merchant's own
 * UCP door (Shopify `lookup_catalog`), handed to the backend as `door_read` in the create body.
 *
 * WHY. The backend's cart-link create proves a mirrored product's variant with a storefront proof stored on its seed
 * (at most 7 days old). A proof that has aged out refuses a variant the store sells right now; get_offers'
 * live read (./ucpLiveOfferRead.js) has often just verified that same variant at the same door. This read asks the
 * door again, in the create, and the backend (pivota-backend services/a2a_door_live_proof.py, proof kind
 * `door_live`, behind its own flag) decides what it proves. THIS MODULE DECIDES NOTHING: it reports what the store said, or nothing.
 *
 * WHAT IS SENT (`door_read`), only when the store ANSWERED about this variant:
 *   { source: 'ucp_lookup_catalog', host, market, variant_id, outcome: 'found', product_handle, available,
 *     price_minor, currency, read_at }
 *   { source: 'ucp_lookup_catalog', host, market, variant_id, outcome: 'not_found', read_at }
 * `host` is the host the read was sent to (the catalog row's merchant host, as posted); `market` the buyer's
 * two-letter market the read was priced for; `variant_id` the bare numeric id; `product_handle` the store's own
 * handle for the product that variant belongs to (normalized as ./ucpLiveOfferRead.js normalizeProductHandle);
 * `price_minor` the store's price in minor units, as the store answered it; `read_at` ISO-8601 UTC.
 *
 * SILENCE IS NOT AN ANSWER. Every other outcome returns null and nothing is sent, so the backend decides exactly as
 * it did before this read existed: no UCP door, a discovery or lookup failure (a 429, a 5xx, a timeout, the host's
 * budget or per-store cap refusing it, an error carried in a 200), a variant missing from the answer without the
 * store's own `not_found` message, an answer that carries an error, an answer for it with no boolean availability, no
 * usable price or currency, or no product handle. ONE attempt, inside `budgetMs`; never a retry. Never throws.
 *
 * MANY VARIANTS (`readVariants`, the product picker's eligibility: src/selection/router.js). The same read for every
 * variant a page shows, in lookups of at most LOOKUP_CHUNK ids (the store's own limit, ./ucpLiveOfferRead.js
 * MAX_IDS_PER_LOOKUP), one after another, all inside ONE `budgetMs`: an id whose lookup did not finish, failed or said
 * nothing about it gets no block. Each block is exactly the one `readVariant` would have sent for that id. It logs ONE
 * line for the whole read (counts and a reason), never a line per variant.
 */

const { MAX_IDS_PER_LOOKUP, normalizeProductHandle, numericVariantId, parseLookup } = require('./ucpLiveOfferRead');
const { currencyExponent } = require('./merchantVariantSource');

const DOOR_READ_SOURCE = 'ucp_lookup_catalog';
const DEFAULT_BUDGET_MS = 2500;
/** Ids per lookup_catalog call: the store's own limit, as every other live read sends it. */
const LOOKUP_CHUNK = MAX_IDS_PER_LOOKUP;
/** The most variants one `readVariants` asks about (the backend's eligibility list: 100). */
const MAX_READ_VARIANTS = 100;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function str(v) {
  return v == null ? '' : String(v).trim();
}

/** The store's price as an exact minor amount in its currency, or null. `amount` is MAJOR units (liveVariantsFrom). */
function minorOf(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  if (!/^[A-Z]{3}$/.test(str(currency))) return null;
  const exp = currencyExponent(currency);
  if (exp === null) return null;
  const minor = Math.round(amount * 10 ** exp);
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

/**
 * @param {{ core: { endpointFor: Function, lookup: Function }, now?: () => number, budgetMs?: number,
 *           log?: (event: string, fields: object) => void }} deps
 *   `core` is a lookup core (./ucpLiveOfferRead.js createLookupCore): its discovery memo, per-store cap, host budget
 *   and shared backoff apply to this read as to every other live read.
 */
function createStartPurchaseDoorReader({ core, now = () => Date.now(), budgetMs = DEFAULT_BUDGET_MS, log } = {}) {
  const noteOne = (outcome, fields) => {
    if (typeof log !== 'function') return;
    try { log('start_purchase_door_read', { outcome, ...fields }); } catch { /* a log never costs the read */ }
  };
  const note = noteOne;

  /** One read; the `door_read` block, or null (nothing learned). */
  async function readVariant({ host, variantId, country } = {}) {
    const h = str(host).toLowerCase();
    const id = numericVariantId(variantId);
    const market = str(country).toUpperCase();
    if (!core || typeof core.endpointFor !== 'function' || typeof core.lookup !== 'function'
      || !HOST_RE.test(h) || !id || id !== str(variantId) || !/^[A-Z]{2}$/.test(market)) {
      note('skipped', { reason: 'input' });
      return null;
    }
    const started = now();
    const deadline = started + budgetMs;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, budgetMs));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const asked = (async () => {
      const endpoint = await core.endpointFor(h);
      if (!endpoint) return { notUcp: true };
      return { payload: await core.lookup(h, endpoint, [id], market, { deadline, freshMerchantRead: true }) };
    })().catch((e) => ({ failed: true, code: str(e && e.code) || 'error', status: e && e.status }));
    let got;
    try {
      got = await Promise.race([asked, timeout]);
    } finally {
      clearTimeout(timer);
    }
    const ms = now() - started;
    if (got.timedOut) { note('silent', { host: h, reason: 'timeout', ms }); return null; }
    if (got.notUcp) { note('silent', { host: h, reason: 'not_ucp', ms }); return null; }
    if (got.failed) {
      note('silent', { host: h, reason: got.code.slice(0, 40), status: Number.isFinite(Number(got.status)) ? Number(got.status) : null, ms });
      return null;
    }
    const parsed = parseLookup(got.payload);
    // An answer that carries an error (a rate limit or fault inside a 200) says nothing, whatever else it holds.
    if (parsed.error) { note('silent', { host: h, reason: 'error_in_answer', ms }); return null; }
    return blockFor(parsed, { host: h, market, id, readAt: new Date(now()).toISOString(), ms });
  }

  /** What the store said about ONE id in a parsed answer: its `door_read` block, or null. `quiet`: no log line. */
  function blockFor(parsed, { host: h, market, id, readAt, ms, quiet = false }) {
    const note = quiet ? () => {} : noteOne;
    const base = { source: DOOR_READ_SOURCE, host: h, market, variant_id: id };
    const live = parsed.variants.get(id);
    if (!live) {
      // ONLY the store's own `not_found` for this id is an answer; a variant simply missing is not.
      if (parsed.notFound.has(id)) {
        note('not_found', { host: h, ms });
        return { ...base, outcome: 'not_found', read_at: readAt };
      }
      note('silent', { host: h, reason: 'variant_absent', ms });
      return null;
    }
    // Every fact the backend needs must be there, or nothing is sent.
    const handle = normalizeProductHandle(live.handle);
    const currency = str(live.currency).toUpperCase();
    const priceMinor = minorOf(live.amount, currency);
    if (typeof live.available !== 'boolean' || !handle || priceMinor === null) {
      note('silent', { host: h, reason: 'incomplete_answer', ms });
      return null;
    }
    note('found', { host: h, available: live.available, currency, ms });
    return {
      ...base, outcome: 'found', product_handle: handle, available: live.available,
      price_minor: priceMinor, currency, read_at: readAt,
    };
  }

  /**
   * The read for many variants of one store: `{<variant_id>: <door_read block>}` for each id the store answered about
   * (an empty object when it said nothing). Bad input asks nothing. Never throws.
   */
  async function readVariants({ host, variantIds, country } = {}) {
    const h = str(host).toLowerCase();
    const market = str(country).toUpperCase();
    const ids = Array.isArray(variantIds) ? [...new Set(variantIds.map((v) => str(v)))] : [];
    if (!core || typeof core.endpointFor !== 'function' || typeof core.lookup !== 'function'
      || !HOST_RE.test(h) || !/^[A-Z]{2}$/.test(market) || ids.length === 0 || ids.length > MAX_READ_VARIANTS
      || ids.some((v) => numericVariantId(v) !== v)) {
      note('skipped', { reason: 'input', many: true });
      return {};
    }
    const started = now();
    const deadline = started + budgetMs;
    const out = {};
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, budgetMs));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    let reason = 'done';
    const asked = (async () => {
      const endpoint = await core.endpointFor(h);
      if (!endpoint) { reason = 'not_ucp'; return; }
      for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
        if (now() >= deadline) { reason = 'budget'; return; }
        const chunk = ids.slice(i, i + LOOKUP_CHUNK);
        let payload;
        try {
          payload = await core.lookup(h, endpoint, chunk, market, { deadline, freshMerchantRead: true });
        } catch (e) {
          reason = (str(e && e.code) || 'error').slice(0, 40);
          return; // one attempt; the rest of the list is not asked after a failure
        }
        const parsed = parseLookup(payload);
        if (parsed.error) { reason = 'error_in_answer'; return; }
        const readAt = new Date(now()).toISOString();
        for (const id of chunk) {
          const block = blockFor(parsed, { host: h, market, id, readAt, ms: now() - started, quiet: true });
          if (block) out[id] = block;
        }
      }
    })().catch(() => { reason = 'error'; });
    let got;
    try {
      got = await Promise.race([asked.then(() => ({})), timeout]);
    } finally {
      clearTimeout(timer);
    }
    // A timed-out read keeps nothing it learned after the budget: what is returned is a copy taken NOW.
    const answered = { ...out };
    note('many', { host: h, reason: got.timedOut ? 'timeout' : reason, asked: ids.length,
      answered: Object.keys(answered).length, ms: now() - started });
    return answered;
  }

  return { readVariant, readVariants };
}

module.exports = {
  createStartPurchaseDoorReader, DOOR_READ_SOURCE, DEFAULT_BUDGET_MS, LOOKUP_CHUNK, MAX_READ_VARIANTS, minorOf,
};

