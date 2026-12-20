'use strict';

// An upstream access refusal is never a zero-hit search. Older gateway
// revisions may have folded it into a successful clarification envelope.
function catalogDenial(operation, status, body) {
  if (operation !== 'find_products_multi' && operation !== 'find_products') return null;
  // Only the backend's explicit auth lookup error is terminal. A generic
  // search outage remains eligible for the configured partial-results path.
  if (status === 503 && (body?.detail?.code === 'CATALOG_AUTH_UNAVAILABLE'
    || body?.error?.details?.code === 'CATALOG_AUTH_UNAVAILABLE'
    || body?.error === 'AUTH_INTROSPECT_UNAVAILABLE'
    || body?.error === 'CATALOG_AUTH_UNAVAILABLE')) return 503;
  const inner = body?.ok === true ? body.data : null;
  for (const v of [status, body?.metadata?.upstream_status, body?.metadata?.proxy_search_fallback?.upstream_status,
    inner?.metadata?.upstream_status, inner?.metadata?.proxy_search_fallback?.upstream_status]) {
    if (v === 401 || v === '401') return 401;
    if (v === 403 || v === '403') return 403;
  }
  return null;
}

function catalogErrorCode(status) {
  return status === 503 ? 'CATALOG_AUTH_UNAVAILABLE' : 'CATALOG_ACCESS_DENIED';
}

function rejectCatalogAccess(res, logger, operation, status) {
  logger.warn({ event: 'catalog_access_denied', operation, upstream_status: status },
    'Product search refused by the catalog service');
  return res.status(status).set('Cache-Control', 'no-store').json({
    status: 'error', success: false, error: catalogErrorCode(status), retriable: false,
  });
}

module.exports = { catalogDenial, catalogErrorCode, rejectCatalogAccess };
