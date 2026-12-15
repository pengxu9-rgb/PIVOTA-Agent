'use strict';

/*
 * The create-time store check (Chance fix plan step 5): a NEW selection reads its store once before the partner gets a
 * link, so a page that cannot be read is answered `store_read_failed` now, not when the buyer opens the link. On a
 * definite refusal (not a product page, not Shopify, no choices) the row is cancelled through the internal state
 * route; on an outage nothing is cancelled and the link goes out (the picker reads again).
 *
 * Answers 'ok' | 'store_read_failed' | 'unknown'. Never throws. Logs nothing but the outcome and the store's HTTP status.
 */

const { SelectionUnavailable, defaultStoreFetch, shopifyOptions } = require('./productOptions');

const PER_HOST_PER_MINUTE = 60;

function createSelectionStoreCheck({ backend, fetchStore, logger, now = Date.now } = {}) {
  const windows = new Map(); // host -> {start, count}: at most PER_HOST_PER_MINUTE create-time reads of one store
  const admit = async (host) => {
    const t = now();
    const w = windows.get(host);
    if (!w || t - w.start >= 60000) {
      windows.set(host, { start: t, count: 1 });
      if (windows.size > 10000) windows.delete(windows.keys().next().value);
      return true;
    }
    w.count += 1;
    return w.count <= PER_HOST_PER_MINUTE;
  };
  let get = fetchStore || null; // the merchant door fetch (productOptions.js), built on the first read

  const log = (fields) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn({ event: 'product_selection_store_check', ...fields }, 'product selection store check');
    } catch {
      // never changes the answer
    }
  };
  return async function check(row, agentId) {
    // Only the store's own definite answer about the page cancels the row (a 404, not a product, not Shopify, no
    // choices). A 401/403 (a bot wall), a 408, a 429, a 5xx (the reader's StoreUnavailable), a transport error or our
    // own rate limit is an outage: the link goes out and the picker reads again.
    let status = null;
    let admitted = true;
    const fetchOnce = async (url, init) => {
      if (!get) get = defaultStoreFetch();
      const res = await get(url, init);
      status = Number(res && res.status);
      return res;
    };
    try {
      await shopifyOptions({
        hosts: [row.merchant_domain], fetchStore: fetchOnce,
        beforeRead: async (host) => (admitted = await admit(host)),
      })({ product_url: row.product_url });
      return 'ok';
    } catch (err) {
      const transient = !admitted || status === null || status === 429 || status >= 500;
      if (!(err instanceof SelectionUnavailable) || transient) {
        log({ outcome: 'unknown', status });
        return 'unknown';
      }
    }
    const cancelled = backend ? await backend.state(row.selection_id, agentId, { version: row.version, action: 'cancel' }) : null;
    log({ outcome: 'store_read_failed', status, cancelled: Boolean(cancelled && cancelled.kind === 'ok') });
    return 'store_read_failed';
  };
}

module.exports = { createSelectionStoreCheck };
