'use strict';

// Inspect before normalization. A title-only nonmatch is distinguishable
// from a suppressed row only while the raw flags are still available.
function clearRead(value, statuses = ['success']) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    !value.error && !value.error_code && !value.code && !value.isError && value.success !== false &&
    value.ok !== false && !value.partial && !value.incomplete && !value.degraded && !value.rows_withheld &&
    !value.safety && !value.suppressed && !value.statusCode && !value.status_code && !value.http_status &&
    !value.upstream_status && (!value.status || statuses.includes(value.status)) &&
    (value.messages == null || (Array.isArray(value.messages) && !value.messages.length));
}

function eligibleRawRow(row, market) {
  if (typeof row?.title !== 'string' || !row.title.trim()) return false;
  const records = [row];
  for (const value of records) {
    if (!clearRead(value, ['success', 'available', 'active', 'in_stock']) || value.withdrawn_at ||
        (market && value.market != null && value.market !== market) ||
        value.commerce_suppressed || value.suppressed_at ||
        value.suppression_reason || value.excluded_by_admission_id || value.rows_withheld ||
        value.non_merch_terminal_hold_v1 || value.transaction_readiness_blocker_v1 || value.source_unavailable_v1 ||
        value.commerce_verification?.required || value.current_own_offer_status === 'unavailable' ||
        value.currentlyNotInStock || value.currently_not_in_stock ||
        ['inventory_quantity', 'inventoryQuantity', 'quantityAvailable'].some(k => value[k] != null && !(value[k] > 0)) ||
        ['serving_eligible', 'buyable', 'transaction_ready', 'available', 'available_for_sale', 'in_stock',
          'inStock', 'availableForSale', 'price_trusted', 'availability_trusted'].some(k => k in value && value[k] !== true)) return false;
    for (const key of ['offers', 'variants', 'sellers']) {
      if (value[key] == null) continue;
      if (!Array.isArray(value[key]) || records.length + value[key].length > 32 ||
          !value[key].every(entry => entry && typeof entry === 'object')) return false;
      records.push(...value[key]);
    }
    for (const key of ['product_payload', 'availability', 'seller', 'offer', 'metadata', 'inventory', 'price',
      'commerce_facts_v1', 'commerceFactsV1', 'commerce_verification']) {
      if (value[key] && typeof value[key] === 'object') {
        if (records.length >= 32) return false;
        records.push(value[key]);
      }
    }
  }
  return true;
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

module.exports = { clearRead, eligibleRawRow, recoverableReadError };
