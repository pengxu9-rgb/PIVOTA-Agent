'use strict';

const { contraryEvidence, evidenceKeys, moneyKeys, positiveAmount } = require('./catalogOfferCompleteness');

const { conflictingVariantFacts } = require('./catalogOfferIdentity');
const { PRICE_READ_AT, oldPriceMode, priceStanding } = require('./searchOldPrice');
const { isoOrNull } = require('./listPriceTiers');

// Inspect before normalization. A title-only nonmatch is distinguishable
// from a suppressed row only while the raw flags are still available.
const clearMessages = value => value == null || (Array.isArray(value) && !value.length);
const positiveStock = value => typeof value === 'string' && /^(?:in[_ -]?stock|available|active|true)$/i.test(value.trim());

// Apply the same per-option veto as hosted ranking before spending quota
// and on the supplier response. Recovery also requires a clean read envelope.
function clearRecord(value, statuses, market, currency) {
  if (contraryEvidence(value, market, currency) || value.code ||
      value.statusCode || value.status_code || value.http_status || value.httpStatus ||
      value.upstream_status || value.upstreamStatus || (value.status && !statuses.includes(value.status)) ||
      !clearMessages(value.messages)) return false;

  // A positive projection cannot override contradictory raw stock. Match the
  // catalog option proof's quantity aliases without coercing booleans or text.
  for (const key of ['quantityAvailable', 'quantity_available', 'stockQuantity']) {
    if (Object.hasOwn(value, key) && !(Number.isSafeInteger(value[key]) && value[key] > 0)) return false;
  }
  for (const key of ['inventory_quantity', 'inventoryQuantity', 'available_quantity', 'availableQuantity',
    'stock_quantity', 'quantity']) {
    if (value[key] != null && !(Number.isFinite(value[key]) && value[key] > 0)) return false;
  }
  for (const key of ['stock_status', 'stockStatus', 'availability_status', 'availabilityStatus']) {
    if (value[key] != null && !positiveStock(value[key])) return false;
  }
  return true;
}

// Follow only this record's evidence. The caller checks the page's rows or
// products separately so a sold-out sibling cannot invalidate a clean result.
function clearRead(record, statuses = ['success'], market, currency) {
  if (conflictingVariantFacts(record)) return false;
  const records = [record];
  for (const value of records) {
    if (!clearRecord(value, statuses, market, currency)) return false;
    for (const key of ['offers', 'variants', 'catalog_variants', 'catalogVariants', 'sellers']) {
      if (value[key] == null) continue;
      if (!Array.isArray(value[key]) || records.length + value[key].length > 32) return false;
      records.push(...value[key]);
    }
    for (const key of evidenceKeys) {
      const child = value[key];
      if (child == null) continue;
      if (typeof child !== 'object') {
        if (key === 'availability' && positiveStock(child)) continue;
        if (moneyKeys.includes(key) && positiveAmount(child)) continue;
        return false;
      }
      if (records.length >= 32) return false;
      records.push(child);
    }
  }
  return true;
}

function eligibleRawRow(row, market, currency) {
  return typeof row?.title === 'string' && !!row.title.trim() &&
    clearRead(row, ['success', 'available', 'active', 'in_stock'], market, currency);
}

// Only the DB read itself may attest to these two technical failures. An
// authorization failure, arbitrary cancellation, pool failure or mixed error
// cannot authorize a call to a different supplier.
function recoverableReadError(error) {
  if (!(error instanceof Error) || !['42P18', 'DB_BUDGET_QUERY_TIMEOUT'].includes(error.code)) return false;
  const fields = ['name', 'stack', 'message', 'code', 'budget_ms', 'waited_ms', 'timer_lag_ms',
    'severity', 'length', 'detail', 'hint', 'position', 'internalPosition', 'internalQuery',
    'where', 'schema', 'table', 'column', 'dataType', 'constraint', 'file', 'line', 'routine'];
  return Object.getOwnPropertyNames(error).every(key => fields.includes(key) &&
    (error[key] == null || ['string', 'number'].includes(typeof error[key])));
}

// Observe the reader, never individual query sites. The caller alone owns
// timeouts and any schema-compatibility retry. A second failure must not
// turn a previous denial or an unsupported column into supplier authority.
function observeNameReads(execute) {
  let failures = 0;
  let preceding = null;
  let technicalFailure = false;
  return {
    async query(...args) {
      try {
        const result = await execute(...args);
        technicalFailure = false;
        preceding = result ?? false;
        return result;
      } catch (error) {
        failures += 1;
        technicalFailure = failures === 1 && recoverableReadError(error);
        throw error;
      }
    },
    permitsRecovery(count, market, currency, env, nowMs) {
      if (!technicalFailure) return false;
      if (preceding === null) return count === 0;
      if (!clearRead(preceding, undefined, market, currency) || preceding.metadata ||
          !Array.isArray(preceding.rows) || preceding.rows.length !== count) return false;
      const checkDate = oldPriceMode(env) === 'on';
      return preceding.rows.every(row => {
        if (!eligibleRawRow(row, market, currency) ||
            !['number', 'string'].includes(typeof row.price) ||
            !Number.isFinite(Number(row.price)) || Number(row.price) <= 0 || row.currency !== currency) return false;
        if (!checkDate) return true;
        // Only the actual catalog offer timestamps the preceding read.
        const readAt = isoOrNull(row.price_checked_at, nowMs);
        return priceStanding({ price: Number(row.price), [PRICE_READ_AT]: readAt }, nowMs) === 'fresh';
      });
    },
  };
}

module.exports = { clearRead, eligibleRawRow, recoverableReadError, observeNameReads };
